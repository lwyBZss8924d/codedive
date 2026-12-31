"""Exercise the native CPython 3.11 data checkpoint over an owned Linux fd 3."""

import argparse
import errno
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import stat
import struct
import sys
import tempfile
import time


MIB = 1024 * 1024
FRAME = struct.Struct(">BHI")
IDENTITY = "a" * 64


def until(label, timeout, observe):
    deadline = time.monotonic() + timeout
    while True:
        found = observe()
        if found is not None:
            return found
        assert time.monotonic() < deadline, f"timed out waiting for {label}"
        time.sleep(.02)


class Kernel:
    def __init__(self, executable, plugin, folder):
        self.channel, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        flags = [str(executable), "-P", "-s", "-B", "-X", "codedive-cell=3",
                 "-X", f"codedive-variables={folder}"]
        env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "PYTHONPATH": str(plugin),
               "PYTHONSAFEPATH": "1", "PYTHONNOUSERSITE": "1"}
        try:
            with child:
                actions = [(os.POSIX_SPAWN_DUP2, child.fileno(), 3)]
                actions += [(os.POSIX_SPAWN_OPEN, fd, "/dev/null", os.O_RDWR, 0) for fd in (0, 1, 2)]
                self.pid = os.posix_spawn(str(executable), flags, env, file_actions=actions)
        except BaseException:
            self.channel.close()
            raise
        self.source = self.channel.makefile("rb")
        self.sequence = 0
        self.status = None

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.source.close()
        self.channel.close()
        try:
            self.reap(4)
        except AssertionError:
            # A direct and still-unreaped child pins its PID until waitpid.
            try:
                os.kill(self.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            self.reap(5)

    def reap(self, timeout):
        def poll():
            if self.status is None:
                pid, status = os.waitpid(self.pid, os.WNOHANG)
                if pid:
                    self.status = os.waitstatus_to_exitcode(status)
            return self.status

        return until("owned kernel exit", timeout, poll)

    def expect(self, event, request=None, timeout=8):
        end = time.monotonic() + timeout
        for _ in range(128):
            left = end - time.monotonic()
            assert left > 0, f"timed out waiting for {event} {request}"
            self.channel.settimeout(left)
            raw = self.source.readline(65537)
            assert raw and len(raw) <= 65536 and raw.endswith(b"\n"), f"incomplete frame before {event} {request}"
            row = json.loads(raw)
            assert row.get("event") != "host_request", "checkpoint issued a host callback"
            if row.get("event") == "error" and row.get("id") == request:
                raise AssertionError(f"kernel error for {request}: {row.get('ename')} {row.get('evalue')}")
            if row.get("event") == event and (request is None or row.get("id") == request):
                return row
        raise AssertionError(f"too many frames before {event} {request}")

    def ready(self):
        row = self.expect("ready")
        assert row.get("protocol") == 3 and row.get("python", "").startswith("3.11.")
        assert isinstance(row.get("variables"), str), "expected Step 32 ready.variables diagnostic"
        return row["variables"]

    def request(self, action, timeout=8, **fields):
        self.sequence += 1
        key = f"p{self.sequence}"
        self.channel.settimeout(2)
        self.channel.sendall(json.dumps({"type": action, "id": key, **fields}).encode() + b"\n")
        done = self.expect("done", key, timeout)
        assert done.get("status") == "ok", f"request {key} failed: {done}"
        return done

    def execute(self, code, timeout=8):
        self.request("execute", timeout, code=code)

    def names(self):
        return set(self.request("list_names")["names"])

    def shutdown(self):
        self.request("shutdown")
        assert self.reap(4) == 0, "kernel shutdown was unclean"


def index(folder):
    with (folder / "variables.bin").open("rb") as source:
        info = os.fstat(source.fileno())
        assert stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_mode & 0o077 == 0
        assert info.st_size <= 256 * MIB and source.read(8) == b"CDVARS1\n"
        records = {}
        for _ in range(4097):
            kind, length, size = FRAME.unpack(source.read(FRAME.size))
            if (kind, length, size) == (0, 0, 0):
                assert source.tell() + 32 == info.st_size
                return records, (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns)
            assert kind in (1, 2) and 1 <= length <= 256 and 1 <= size <= 16 * MIB
            assert source.tell() + length + size <= info.st_size - FRAME.size - 32
            name = source.read(length).decode("utf-8")
            assert name not in records, f"duplicate saved name {name}"
            if kind == 1:
                records[name] = size
                source.seek(size, os.SEEK_CUR)
            else:
                assert size <= 64
                records[name] = source.read(size).decode("ascii")
        raise AssertionError("checkpoint has no bounded terminal frame")


def small_image(folder):
    file = folder / "variables.bin"
    assert file.stat().st_size < 65536, "ordinary checkpoint is unexpectedly large"
    return file.read_bytes()


def new_folder(root, identity=IDENTITY):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    result = root / identity
    result.mkdir(mode=0o700)
    return result


SEED = r"""import socket as _socket
_reducer_calls = []
class _Reducer:
    def __reduce_ex__(self, protocol):
        _reducer_calls.append('reduce_ex')
        raise AssertionError('unexpected reduce_ex')
    def __reduce__(self):
        _reducer_calls.append('reduce')
        raise AssertionError('unexpected reduce')
kept25 = 4100
gone25 = 'remove this binding'
pair25 = [b'\x00\xff', {'雪': ('𐐷\x00', True, None)}]
alias25 = pair25
雪25 = 'café 👩‍💻'
nan25 = float('nan')
minus25 = -0.0
sock25 = _socket.socket(_socket.AF_UNIX)
large25 = b'X' * (20 * 1024 * 1024)
reducer25 = _Reducer()
nested25 = [1, reducer25]
small25 = 'still savable'
assert pair25 is alias25
"""

CHANGE = """import asyncio as _asyncio
import os as _os
del gone25
kept25 = 4101
async def _later():
    while not _os.path.exists('release-late'):
        await _asyncio.sleep(.01)
    globals()['late25'] = 'after done'
    _os.close(_os.open('late-observed', _os.O_CREAT | _os.O_EXCL | _os.O_WRONLY, 0o600))
    while not _os.path.exists('release-final'):
        await _asyncio.sleep(.01)
    assert not _reducer_calls
    globals()['late25'] = 'after quiet save'
    _os.close(_os.open('final-observed', _os.O_CREAT | _os.O_EXCL | _os.O_WRONLY, 0o600))
_task = _asyncio.create_task(_later())
assert not _reducer_calls
"""

RESTORED = r"""import math as _math
assert kept25 == 4101 and late25 == 'after quiet save' and small25 == 'still savable'
assert 雪25 == 'café 👩‍💻'
assert _math.isnan(nan25) and _math.copysign(1.0, minus25) == -1.0
assert pair25 == alias25 == [b'\x00\xff', {'雪': ('𐐷\x00', True, None)}]
assert pair25 is not alias25
pair25.append(3)
assert len(alias25) == 2
assert not any(name in globals() for name in ('gone25', 'sock25', 'large25', 'reducer25', 'nested25'))
"""


def exercise(start, root):
    folder = new_folder(root / "saved")
    with start(folder) as old:
        assert old.ready() == ""
        old.execute(SEED)
        records, initial = index(folder)
        original = small_image(folder)
        assert records["sock25"] == records["reducer25"] == records["nested25"] == "unsupported-type"
        assert records["large25"] == "variable-limit" and isinstance(records["small25"], int)
        time.sleep(1.85)
        assert index(folder)[1] == initial and small_image(folder) == original, "unchanged quiet snapshot republished"

        old.execute("assert not _reducer_calls\n_touch = 7")
        assert small_image(folder) == original, "an unchanged namespace produced different bytes"
        unchanged = index(folder)[1]
        old.execute(CHANGE)
        completed = time.monotonic()
        records, changed = index(folder)
        assert "gone25" not in records and "late25" not in records and changed[:2] != unchanged[:2]
        (root / "release-late").touch(exist_ok=False)
        until("late task mutation", 3, lambda: True if (root / "late-observed").exists() else None)

        def late_save():
            current = index(folder)
            return current if "late25" in current[0] else None

        _, late = until("idle timer publication", 7, late_save)
        assert time.monotonic() - completed >= 1.0 and late[:2] != changed[:2], "late state skipped the timer"
        before = small_image(folder)
        with (folder / "writer").open("r+b") as writer:
            try:
                fcntl.lockf(writer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                assert error.errno in (errno.EACCES, errno.EAGAIN), error
            else:
                raise AssertionError("live kernel did not hold the checkpoint writer lock")
        with start(folder) as contender:
            assert contender.reap(7) != 0, "two kernels opened the same checkpoint"
            contender.channel.settimeout(1)
            assert contender.source.read(1) == b"", "contending kernel announced readiness"
        assert small_image(folder) == before and "late25" in old.names()
        # Release the second change only after seeing the first on disk.
        # No execute request can stage a new generation from here on.
        (root / "release-final").touch(exist_ok=False)
        until("post-timer mutation", 3, lambda: True if (root / "final-observed").exists() else None)
        assert small_image(folder) == before
        old.shutdown()
        assert small_image(folder) != before, "shutdown lost the mutation after the quiet save"

    with start(folder) as fresh:
        notice = fresh.ready()
        for fragment in ("sock25 (unsupported-type)", "large25 (variable-limit)", "reducer25 (unsupported-type)"):
            assert fragment in notice, f"omission missing from restore notice: {fragment}"
        restored = small_image(folder)
        fresh.shutdown()
        assert small_image(folder) == restored, "read-only shutdown discarded omitted names"
    with start(folder) as fresh:
        fresh.ready()
        fresh.execute(RESTORED)
        fresh.shutdown()

    for name, identity, data in [
        ("binding", "b" * 64, before),
        ("corrupt", IDENTITY, before[:-1] + bytes([before[-1] ^ 1])),
        ("truncated", IDENTITY, before[:-43]),
    ]:
        invalid = new_folder(root / name, identity)
        file = invalid / "variables.bin"
        file.write_bytes(data)
        with start(invalid) as fresh:
            notice = fresh.ready().lower()
            assert "damaged or incompatible" in notice and "empty python namespace" in notice, name
            assert not {"kept25", "pair25", "alias25", "late25"} & fresh.names(), name
            assert file.read_bytes() == data, f"{name} startup overwrote the source evidence"
            fresh.shutdown()
            assert file.read_bytes() == data, f"{name} shutdown overwrote the source evidence"
        with start(invalid) as fresh:
            assert "damaged or incompatible" in fresh.ready().lower()
            fresh.execute("fresh25 = 27\nassert fresh25 == 27")
            fresh.shutdown()


def exercise_final_save_boundaries(start, root):
    # Neither an unfinished cell nor a rejected one authorizes publishing
    # its partial assignments over the previous successful generation.
    for case in ("running", "failed"):
        folder = new_folder(root / case)
        with start(folder) as peer:
            assert peer.ready() == ""
            peer.execute("answer = 42")
            before = small_image(folder)
            if case == "running":
                code = ("import asyncio as _aio\nanswer = -1\n"
                        "with open('running-marker', 'x'): pass\nawait _aio.sleep(60)")
            else:
                code = "answer = -1\nraise ValueError('stop before saving')"
            peer.channel.sendall(json.dumps({"type": "execute", "id": case, "code": code}).encode() + b"\n")
            if case == "running":
                until("pending assignment", 4, lambda: True if (root / "running-marker").exists() else None)
            else:
                done = peer.expect("done")
                assert done["id"] == case and done["status"] == "error"
            peer.shutdown()
            assert small_image(folder) == before, f"shutdown persisted a {case} cell"


def exercise_aggregate(start, root):
    assert shutil.disk_usage(root).free >= 550 * MIB, "extended case needs 550 MiB of free fixture space"
    folder = new_folder(root / "aggregate")
    with start(folder) as peer:
        assert peer.ready() == ""
        peer.execute("""_payload = b'Z' * (16 * 1024 * 1024 - 5)
for _i in range(17):
    globals()[f'cap{_i:02d}'] = _payload
after25 = True
assert cap00 is cap16
""", timeout=100)
        records, info = index(folder)
        assert all(records[f"cap{i:02d}"] == 16 * MIB for i in range(15))
        assert records["cap15"] == records["cap16"] == "snapshot-limit" and records["after25"] == 1
        assert 240 * MIB < info[2] <= 256 * MIB
        # Reading the frame index seeks over the payloads. EOF follows the committed done.
        peer.channel.shutdown(socket.SHUT_WR)
        assert peer.reap(40) == 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("python", type=Path)
    parser.add_argument("plugin", type=Path)
    parser.add_argument("--extended", action="store_true")
    args = parser.parse_args()
    assert os.uname().sysname == "Linux" and os.uname().machine == "x86_64" and sys.version_info[:2] == (3, 11)
    assert os.listdir("/sys/class/net") == ["lo"], "use a private loopback-only namespace"
    assert args.python.is_absolute() and args.plugin.is_absolute(), "supply absolute interpreter and plugin paths"
    executable, plugin = args.python.resolve(strict=True), args.plugin.resolve(strict=True)
    assert (plugin / "sitecustomize.cpython-311-x86_64-linux-gnu.so").is_file()
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="codedive-vars-fd3-", dir="/tmp") as scratch:
        work = Path(scratch).resolve()
        previous = Path.cwd()
        os.chdir(work)
        try:
            def start(folder):
                return Kernel(executable, plugin, folder)

            exercise(start, work)
            exercise_final_save_boundaries(start, work)
            if args.extended:
                exercise_aggregate(start, work)
        finally:
            os.chdir(previous)
    print(json.dumps({"data_only_fd3": True, "quiet_and_late": True, "shutdown_after_quiet": True,
                      "read_only_preserved": True, "partial_cells_excluded": 2, "rejected_generations": 3,
                      "single_writer": True, "aggregate_exercised": args.extended}))


if __name__ == "__main__":
    main()
