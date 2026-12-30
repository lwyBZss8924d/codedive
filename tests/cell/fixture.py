"""Deterministic Step 13 test peer. A trusted runner supplies Unix socket fd 3.

Use a private cwd or --state-root for snapshot files. Add --reject-env NAME
to check a synthetic provider marker by key presence only. Fixed execute
commands are listed in Peer.execute. This fixture evaluates no code.
"""

import argparse
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time


MAX_FRAME = 4 * 1024 * 1024
MAX_STATE = 4096
STORE_GROUP = re.compile(r"fixture_store_group\((0|[1-9][0-9]{0,2})\)")
ESCAPED = "one\ntwo\tthree C:\\new\n"
HOST_CALLS = {
    "host_echo()": {"type": "echo", "text": "fixture echo"},
    "host_denied()": {"type": "list_files"},
    "read_fixture()": {"type": "read_file", "path": "fixture.txt"},
    "host_shell()": {
        "type": "bash",
        "command": r"printf 'cell stdout\n'; printf 'cell stderr\n' >&2; exit 23",
    },
    "host_capacity()": {"type": "bash", "command": "cat capacity.txt"},
    "host_capacity_poll()": {"type": "bash_poll", "handle": "job-2"},
    "host_shell_denied()": {"type": "bash_kill", "handle": "job-1"},
}
GUARDED_KEYS = ("CODEDIVE_TEST_PROVIDER_MARKER", "OPENAI_API_KEY")


def json_bytes(value):
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8")


def state_limit(request, key):
    value = request.get(key, MAX_STATE)
    if type(value) is not int or value < 0:
        raise ValueError("fixture state limits must be nonnegative integers")
    return min(value, MAX_STATE)


def publish(path, content):
    fd, temporary = tempfile.mkstemp(prefix=".cell-fixture-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(content)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


class Peer:
    def __init__(self, channel, root, live_log=None):
        self.channel = channel
        self.root = root
        self.live_log = self.state_path(str(live_log)) if live_log is not None else None
        self.groups = {}
        self.x = None
        self.pending = None
        self.callback_count = 0
        self.descendant = None

    def trace(self, event, **fields):
        if self.live_log is None:
            return
        fd = os.open(self.live_log, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "ab") as log:
            if not stat.S_ISREG(os.fstat(log.fileno()).st_mode):
                raise ValueError("live-tool trace must be a regular file")
            log.write(json_bytes({"event": event, **fields}))

    def send(self, event, **fields):
        self.channel.sendall(json_bytes({"event": event, **fields}))

    def done(self, request_id, status="ok", **fields):
        self.send("done", id=request_id, status=status, **fields)

    def error(self, request_id, name, reason):
        self.send("error", id=request_id, ename=name, evalue=reason, traceback=[])
        if request_id is not None:
            self.done(request_id, "error")

    def output(self, request_id, text):
        self.send("stdout", id=request_id, text=text)

    def execute(self, request_id, code):
        group = STORE_GROUP.fullmatch(code)
        if group is not None:
            index = int(group[1])
            self.trace("store", id=request_id, index=index)
            if index > 130:
                self.error(request_id, "FixtureCommandError", "fixture group index out of range")
                return
            values = {f"fixture_{index:03}_{column}": 4 * index + column for column in range(4)}
            if self.groups.keys() & values.keys():
                self.error(request_id, "FixtureDuplicateEffect", "fixture names already stored")
                return
            self.groups.update(values)
            self.send("result", id=request_id, text=json_bytes({"stored": list(values)}).decode().rstrip("\n"))
        elif code == "fixture_inventory()":
            self.trace("inventory", id=request_id)
            self.send("result", id=request_id, text=json_bytes(self.groups).decode().rstrip("\n"))
        elif code == "x = 41":
            self.x = 41
        elif code == "print(x + 1)":
            if self.x is None:
                self.error(request_id, "NameError", "x is undefined")
                return
            self.output(request_id, f"{self.x + 1}\n")
        elif code == "x":
            if self.x is None:
                self.error(request_id, "NameError", "x is undefined")
                return
            self.send("result", id=request_id, text=str(self.x))
        elif code in ("raise ValueError('fixture error')", 'raise ValueError("fixture error")'):
            self.error(request_id, "ValueError", "fixture error")
            return
        elif code in ("print_escaped()", r'print("one\ntwo\tthree C:\\new")'):
            self.output(request_id, ESCAPED)
        elif code == "large_output()":
            self.output(request_id, "x" * 150000)
            self.send("stderr", id=request_id, text="文\t\n" * 50000)
            self.send("result", id=request_id, text="end-" * 40000)
            self.send("display", id=request_id, data={"text/plain": "d" * 150000})
            for i in range(8):
                self.output(request_id, str(i) * 32768)
        elif code in HOST_CALLS:
            self.callback_count += 1
            callback = f"fixture-host-{self.callback_count}"
            self.pending = (request_id, callback, code)
            self.send("host_request", id=callback, data=HOST_CALLS[code])
            return
        elif code in ("wait()", "ignore_interrupt()"):
            if code == "wait()":
                self.trace("wait", id=request_id)
            self.pending = (request_id, None, code)
            self.output(request_id, "waiting\n")
            return
        elif code == "hold_child()":
            script = str(Path(__file__).resolve(strict=True))
            self.descendant = subprocess.Popen(
                [sys.executable, "-I", "-B", script, "--sleep-descendant"],
                env={}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, pass_fds=(3,),
            )
            self.pending = (request_id, None, code)
            self.output(request_id, f"descendant {self.descendant.pid}\n")
            return
        elif code != "pass":
            self.error(request_id, "FixtureCommandError", "unsupported fixture command")
            return
        self.done(request_id)

    def host_reply(self, frame):
        reply_id, data = frame.get("id"), frame.get("data")
        if not isinstance(reply_id, str) or not isinstance(data, dict):
            self.error(None, "ProtocolError", "host_reply needs an id and data object")
            return
        if self.pending is None or reply_id != self.pending[1]:
            return
        request_id, _, code = self.pending
        self.pending = None
        status = data.get("status")
        if status == "error" and isinstance(data.get("error"), str):
            self.error(request_id, "RuntimeError", data["error"][:1024])
            return
        if status != "ok" or "result" not in data:
            self.error(request_id, "ProtocolError", "invalid fixture host result")
            return
        result = data["result"]
        if code in ("host_capacity()", "host_capacity_poll()"):
            expected = "中" * 174762 + "\n... [902853 bytes dropped] ...\n" + "中" * 524287 + "\n"
            if not isinstance(result, dict) or result.get("output") != expected or result.get("bytes") != 3000001:
                self.error(request_id, "ProtocolError", "missing or broken UTF-8 job output")
                return
            self.send("result", id=request_id, text="full job data verified")
            self.done(request_id)
            return
        if code == "host_shell()":
            if not isinstance(result, dict):
                self.error(request_id, "ProtocolError", "fixture shell result needs a job object")
                return
            encoded = json_bytes(result)
            if len(encoded) > MAX_STATE:
                self.error(request_id, "ProtocolError", "fixture shell result is too large")
                return
            self.send("result", id=request_id, text=encoded.decode("utf-8"))
            self.done(request_id)
            return
        if code == "host_shell_denied()":
            self.error(request_id, "ProtocolError", "denied bash_kill unexpectedly returned a result")
            return
        if isinstance(result, dict):
            result = result.get("text")
        if not isinstance(result, str) or len(result.encode("utf-8")) > MAX_STATE:
            self.error(request_id, "ProtocolError", "fixture host result needs bounded text")
            return
        self.output(request_id, result if code == "read_fixture()" else result + "\n")
        self.done(request_id)

    def stop_descendant(self):
        if self.descendant is None:
            return
        child, self.descendant = self.descendant, None
        if child.poll() is None:
            child.terminate()
        try:
            child.wait(timeout=1)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait(timeout=1)

    def interrupt(self, frame):
        target = frame.get("id")
        if "id" in frame and not isinstance(target, str):
            self.error(None, "ProtocolError", "interrupt id must be a string")
            return
        if self.pending is not None and (target is None or target == self.pending[0]):
            request_id, _, code = self.pending
            if code == "ignore_interrupt()":
                return
            if code == "wait()":
                self.trace("interrupt", id=request_id)
            self.pending = None
            if code == "hold_child()":
                self.stop_descendant()
            self.error(request_id, "KeyboardInterrupt", "")

    def state_path(self, name):
        if not isinstance(name, str) or not name:
            raise ValueError("missing fixture state path")
        path = Path(name)
        if not path.is_absolute():
            path = self.root / path
        resolved = path.resolve()
        if resolved != path or resolved == self.root or not resolved.is_relative_to(self.root):
            raise ValueError("fixture state path leaves its root or uses an alias")
        try:
            info = path.lstat()
        except FileNotFoundError:
            return path
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("fixture state file must be regular")
        return path

    def snapshot(self, request_id, frame, path, limit, per_variable):
        manifest_path = self.state_path(frame.get("manifest_path"))
        if path == manifest_path or type(frame.get("prune_oversized", False)) is not bool:
            raise ValueError("invalid fixture snapshot destination or prune flag")
        state = {} if self.x is None else {"x": self.x}
        body = json_bytes(state)
        if len(body) > limit or (state and len(str(self.x)) > per_variable):
            raise ValueError("fixture snapshot exceeds byte limit")
        saved = list(state)
        manifest = {
            "version": 1, "savedNames": saved, "skipped": [], "pruned": [], "bytes": len(body),
            "pythonVersion": "fixture", "timestamp": "2026-01-01T00:00:00.000Z",
        }
        publish(path, body)
        publish(manifest_path, json_bytes(manifest))
        self.done(request_id, saved=saved, skipped=[], pruned=[], bytes=len(body))

    def restore(self, request_id, path, limit, per_variable):
        try:
            with path.open("rb") as file:
                body = file.read(limit + 1)
        except FileNotFoundError:
            self.done(request_id, restored=[], failed=[], reason="snapshot not found")
            return
        if len(body) > limit:
            raise ValueError("fixture snapshot exceeds byte limit")
        state = json.loads(body.decode("utf-8"))
        if type(state) is not dict or (state and (set(state) != {"x"} or type(state["x"]) is not int
                                                   or state["x"] != 41 or per_variable < 2)):
            raise ValueError("invalid fixture snapshot")
        self.x = state.get("x")
        self.done(request_id, restored=list(state), failed=[])

    def dispatch(self, frame):
        kind, request_id = frame.get("type"), frame.get("id")
        if kind == "host_reply":
            self.host_reply(frame)
            return True
        if kind == "interrupt":
            self.interrupt(frame)
            return True
        if kind == "shutdown":
            if isinstance(request_id, str) and request_id:
                self.done(request_id)
            return False
        if kind not in ("execute", "snapshot", "restore", "list_names") or not isinstance(request_id, str) or not request_id:
            self.error(None, "ProtocolError", "expected a supported request and a string id")
            return True
        if self.pending is not None:
            self.error(request_id, "KernelBusy", "fixture cell is waiting")
            return True
        if kind == "execute":
            if isinstance(frame.get("code"), str):
                self.execute(request_id, frame["code"])
            else:
                self.error(request_id, "ProtocolError", "execute needs string code")
        elif kind == "list_names":
            self.done(request_id, names=sorted([*self.groups, *(["x"] if self.x is not None else [])]))
        else:
            try:
                path = self.state_path(frame.get("path"))
                limit = state_limit(frame, "max_bytes")
                per_variable = state_limit(frame, "max_variable_bytes")
                if kind == "snapshot":
                    self.snapshot(request_id, frame, path, limit, per_variable)
                else:
                    self.restore(request_id, path, limit, per_variable)
            except (OSError, ValueError, RuntimeError):
                self.done(request_id, "error", reason="fixture state operation failed")
        return True

    def serve(self):
        self.trace("start")
        self.send("ready", protocol=3)
        with self.channel.makefile("rb") as stream:
            while raw := stream.readline(MAX_FRAME + 1):
                if len(raw) > MAX_FRAME or not raw.endswith(b"\n"):
                    self.error(None, "ProtocolError", "invalid fixture frame boundary")
                    return 1
                try:
                    frame = json.loads(raw.decode("utf-8"))
                    if not isinstance(frame, dict):
                        raise ValueError
                except (ValueError, RecursionError):
                    self.error(None, "ProtocolError", "invalid fixture JSON frame")
                    continue
                if not self.dispatch(frame):
                    break
        return 0


def main():
    if sys.argv[1:] == ["--sleep-descendant"]:
        # A deliberate test case retains fd 3 after the caller kills the peer.
        # The test runner owns this process group and should reap it afterwards.
        os.fstat(3)
        time.sleep(300)
        return 0

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-root", type=Path, default=Path.cwd())
    parser.add_argument("--reject-env", action="append", default=[])
    parser.add_argument("--live-log", type=Path, help="append fixed fixture events inside the private state root")
    args = parser.parse_args()
    with socket.socket(fileno=3) as channel:
        channel.set_inheritable(False)
        peer = Peer(channel, args.state_root.resolve(strict=True), args.live_log)
        if any(key in os.environ for key in (*GUARDED_KEYS, *args.reject_env)):
            peer.error(None, "FixtureEnvironmentError", "forbidden environment key is present")
            return 2
        try:
            return peer.serve()
        except (BrokenPipeError, ConnectionResetError):
            return 0
        finally:
            peer.stop_descendant()


if __name__ == "__main__":
    raise SystemExit(main())
