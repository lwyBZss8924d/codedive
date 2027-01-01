"""Private fd 3 bridge probe. Run only beside the matching native Linux plugin."""

import argparse
import json
import os
from pathlib import Path
import signal
import socket
import tempfile
import time


class Peer:
    def __init__(self, channel):
        self.channel = channel
        self.buffer = bytearray()
        self.events = []

    def send(self, **command):
        self.channel.settimeout(2)
        self.channel.sendall(json.dumps(command).encode() + b"\n")

    def execute(self, cell, code, background=True):
        self.send(type="execute", id=cell, code=code, background=background)

    def wait(self, test, label):
        deadline = time.monotonic() + 7
        while not test():
            remaining = deadline - time.monotonic()
            assert remaining > 0, f"timed out waiting for {label}"
            at = self.buffer.find(b"\n")
            if at < 0:
                self.channel.settimeout(remaining)
                chunk = self.channel.recv(8192)
                assert chunk, f"bridge closed before {label}"
                self.buffer.extend(chunk)
                assert len(self.buffer) < 512 * 1024
                continue
            self.events.append(json.loads(bytes(self.buffer[:at])))
            del self.buffer[:at + 1]
            assert len(self.events) < 512, f"too many frames before {label}"

    def frames(self, event, **fields):
        return [
            row for row in self.events
            if row["event"] == event and all(row.get(key) == value for key, value in fields.items())
        ]

    def text(self, cell):
        return "".join(row["text"] for row in self.frames("stdout", id=cell))

    def expect(self, event, **fields):
        self.wait(lambda: self.frames(event, **fields), (event, fields))
        return self.frames(event, **fields)[0]


CELL_A = """import asyncio, os, sys, time
shared = 7
gate_a = asyncio.Event()
print('A.wait')
await gate_a.wait()
answer_a = await rlm.host_request('echo', {'text': 'request:A'})
os.write(1, b'RAW-A\\n')
print('A.reply', answer_a['text'], shared)
print('A.err', file=sys.stderr)
async def later_a():
    while not os.path.exists('late-a'):
        await asyncio.sleep(.01)
    print('A.late')
late_a_task = asyncio.create_task(later_a())
"""

CELL_B = """shared += 35
print('B.wait')
gate_a.set()
while not os.path.exists('release-b'):
    await asyncio.sleep(.01)
answer_b = await rlm.host_request('echo', {'text': 'request:B'})
print('B.reply', answer_b['text'], shared)
print('B.err', file=sys.stderr)
"""

CELL_C = """try:
    print('C.body')
    time.sleep(25)
finally:
    print('C.finally-enter')
    while not os.path.exists('release-c'):
        await asyncio.sleep(.01)
    print('C.finally-exit')
"""

CELL_D = """assert 'duplicate_ran' not in globals()
assert 'refused_ran' not in globals()
print('D.wait')
while not os.path.exists('release-d'):
    await asyncio.sleep(.01)
print('D.done')
"""


def collection_pages(peer):
    # Drive the real extension with a scripted host so malformed continuations
    # and stale replies cannot turn a partial collection into a success.
    def item(index):
        return dict(rlm_child_id=f"child-{index}", status="done", settled=True,
                    answer_text=f"answer {index} 雪")

    def page(index):
        return dict(page=[item(index)], cursor=f"next-{index}")

    def request(cell, index):
        def calls():
            return peer.frames("host_request", cell_id=cell)
        peer.wait(lambda: len(calls()) > index or peer.frames("done", id=cell), (cell, index))
        assert len(calls()) > index, (cell, index, peer.frames("error", id=cell))
        call = calls()[index]
        if index:
            assert call["data"] == {"type": "rlm.collect", "cursor": f"next-{index - 1}"}
        else:
            assert call["data"]["type"] == "rlm.collect" and not call["data"]["targets"]
        return call["id"]

    def reply(key, payload):
        peer.send(type="host_reply", id=key, data={"status": "ok", "result": payload})

    code = "collected = await rlm.collect()"
    peer.execute("full", code + "\nassert [r.answer_text for r in collected] == "
                 "[f'answer {i} 雪' for i in range(16)]")
    for i in range(16):
        reply(request("full", i), page(i) if i < 15 else {"results": [item(i)]})
    peer.expect("done", id="full", status="ok")

    invalid = [
        ("repeated", [page(0), page(0)]),
        ("missing", [page(0), {"page": [item(1)]}]),
        ("extra", [page(0), {"results": [item(1)], "cursor": "another"}]),
        ("wrong-type", [page(0), {"results": ["bad"]}]),
        ("empty-key", [dict(page=[], cursor="")]),
        ("long-key", [dict(page=[], cursor="雪" * 342)]),
        ("overflow", [page(i) for i in range(16)]),
    ]
    for name, sequence in invalid:
        peer.execute(name, code)
        for i, frame in enumerate(sequence):
            reply(request(name, i), frame)
        peer.expect("error", id=name, ename="RuntimeError")
        peer.expect("done", id=name, status="error")
        assert len(peer.frames("host_request", cell_id=name)) == len(sequence)

    peer.execute("interrupted", code)
    reply(request("interrupted", 0), page(0))
    late = request("interrupted", 1)
    peer.send(type="interrupt", id="interrupted")
    peer.expect("done", id="interrupted", status="error")
    peer.execute("after", "assert len(collected) == 16\n" + code + "\nassert not collected")
    fresh = request("after", 0)
    assert fresh != late
    reply(late, {"results": [item(1)]})
    reply(fresh, {"results": []})
    peer.expect("done", id="after", status="ok")


def run(peer):
    peer.expect("ready", protocol=3, background=True)
    peer.execute("a", CELL_A)
    peer.wait(lambda: "A.wait" in peer.text("a"), "A waiting")
    peer.execute("b", CELL_B)
    peer.wait(lambda: "B.wait" in peer.text("b"), "B waiting")

    a = peer.expect("host_request", cell_id="a")
    assert a["data"] == {"type": "echo", "text": "request:A"}
    peer.execute("b", "duplicate_ran = True")
    peer.expect("error", id=None, ename="ProtocolError")
    peer.send(type="host_reply", id="stale", data={"status": "ok", "result": {"text": "stale"}})
    peer.send(type="host_reply", id=a["id"], data={"status": "ok", "result": {"text": "bound-A"}})
    peer.expect("done", id="a", status="ok")
    assert not peer.frames("done", id="b"), "A's settlement waited for B"
    assert "A.reply bound-A 42\n" in peer.text("a")
    assert any("RAW-A" in frame["text"] for frame in peer.frames("stdout", id=None))

    Path("late-a").touch()
    peer.wait(lambda: "A.late\n" in peer.text("a"), "late A ownership")
    assert "A." not in peer.text("b") and "RAW-A" not in peer.text("a")
    Path("release-b").touch()
    b = peer.expect("host_request", cell_id="b")
    assert b["id"] != a["id"]
    assert b["data"] == {"type": "echo", "text": "request:B"}
    peer.send(type="host_reply", id=a["id"], data={"status": "ok", "result": {"text": "wrong-A"}})
    peer.send(type="host_reply", id=b["id"], data={"status": "ok", "result": {"text": "bound-B"}})
    peer.expect("done", id="b", status="ok")
    assert peer.text("b") == "B.wait\nB.reply bound-B 42\n"

    peer.execute("c", CELL_C)
    peer.wait(lambda: "C.body" in peer.text("c"), "C in synchronous step")
    peer.execute("refused", "refused_ran = True")
    peer.expect("error", id="refused", ename="KernelBusy")
    peer.expect("done", id="refused", status="error")
    assert not peer.frames("accepted", id="refused")

    peer.send(type="interrupt", id="c")
    peer.wait(lambda: "C.finally-enter" in peer.text("c"), "C finalizer started")
    peer.send(type="interrupt", id="c")
    peer.send(type="interrupt", id="a")
    peer.execute("d", CELL_D)
    peer.wait(lambda: "D.wait\n" in peer.text("d"), "D waiting beside C finalizer")
    assert not peer.frames("done", id="c"), "a second interruption cut off C's finalizer"
    Path("release-c").touch()
    peer.expect("error", id="c", ename="KeyboardInterrupt")
    peer.expect("done", id="c", status="error")
    assert "C.finally-exit\n" in peer.text("c")
    assert not peer.frames("done", id="d"), "interrupt leaked to D"
    Path("release-d").touch()
    peer.expect("done", id="d", status="ok")
    assert peer.text("d") == "D.wait\nD.done\n"

    for cell in ("a", "b", "c", "d"):
        assert len(peer.frames("accepted", id=cell)) == 1, cell
        assert len(peer.frames("done", id=cell)) == 1, cell
        assert next(row for row in peer.events if row.get("id") == cell)["event"] == "accepted", cell

    assert "".join(row["text"] for row in peer.frames("stderr", id="a")) == "A.err\n"
    assert "".join(row["text"] for row in peer.frames("stderr", id="b")) == "B.err\n"
    collection_pages(peer)
    peer.send(type="shutdown", id="shutdown")
    peer.expect("done", id="shutdown", status="ok")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("python", type=Path)
    parser.add_argument("plugin", type=Path)
    args = parser.parse_args()
    assert os.uname().sysname == "Linux" and os.uname().machine == "x86_64"
    executable, plugin = args.python.resolve(strict=True), args.plugin.resolve(strict=True)
    assert (plugin / "sitecustomize.cpython-311-x86_64-linux-gnu.so").is_file()
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "PYTHONPATH": str(plugin),
           "PYTHONSAFEPATH": "1", "PYTHONNOUSERSITE": "1"}
    flags = [str(executable), "-P", "-s", "-B", "-X", "codedive-cell=3", "-X", "codedive-children=1"]
    with tempfile.TemporaryDirectory(prefix="codedive-bridge-test-") as scratch:
        cwd = Path.cwd()
        os.chdir(scratch)
        try:
            parent, child = socket.socketpair()
            with parent, child:
                actions = [(os.POSIX_SPAWN_DUP2, child.fileno(), 3)]
                actions += [(os.POSIX_SPAWN_OPEN, fd, "/dev/null", os.O_RDWR, 0) for fd in (0, 1, 2)]
                pid = os.posix_spawn(str(executable), flags, env, file_actions=actions)
                child.close()
                reaped = False
                try:
                    run(Peer(parent))
                    deadline = time.monotonic() + 3
                    while time.monotonic() < deadline:
                        exited, status = os.waitpid(pid, os.WNOHANG)
                        if exited:
                            reaped = True
                            assert os.waitstatus_to_exitcode(status) == 0
                            break
                        time.sleep(.01)
                    assert reaped, "bridge failed to exit after shutdown"
                finally:
                    if not reaped:
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        os.waitpid(pid, 0)
        finally:
            os.chdir(cwd)
    print(json.dumps({"independent_completion": True, "callback_owners": ["a", "b"],
                      "collect_pages": 16, "rejected_sequences": 7, "cancelled_collect": True,
                      "withdrawn_offer": True, "completed_finalizer": True, "reaped": True}))


if __name__ == "__main__":
    main()
