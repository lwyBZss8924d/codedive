# Session and editor policy checks

The [session contracts](specs/Lib.antt) use append order for v3 links.
The adapter resolves IDs to one-based indices, maps a null root to zero
and uses an out-of-range index for missing parents. It rejects duplicate
and disconnected rows with a byte-offset diagnostic. The first accepted
ID remains usable. On a branch, the walk scans newest first and returns
exactly the selected leaf's ancestor indices. A partial view may begin
below its parent. User tickets seen on other branches stay spent.

The lease epoch is the acquisition token. A writer also needs the same
PID and process start time. Tail repair bounds the read and decides how
many bytes to retain after parsing and stripping zero padding. The queue
stores a checkpoint of parked state and ticket order. Its SHA-256 covers
the exact JSON payload. The reader accepts the original two-field layout
for compatibility. New envelopes require a matching digest and final LF.
A checksum detects damage but cannot authenticate a replacement file.

Parsing, hashing, process observation, file operations and Unicode grapheme
segmentation are outside these decision contracts. Run the native tests
from a configured Linux checkout with the pinned compiler.

```sh
bazel build //crates/codedive-session:codedive_session //crates/codedive-tui:codedive_tui
bazel test --test_env=PATH //crates/codedive-session:session_test //crates/codedive-tui:editor_test \
    //crates/codedive-session/policy:session_policy_test //crates/codedive-tui/policy:tui_policy_test
bazel aquery --output=jsonproto //crates/codedive-session/policy:session_policy |
    bun crates/codedive-session/probe/mutations.ts
```

The probe uses the Bazel logic roots, a separate output directory for each
body, and the same warning-denying nightly compiler as the dialect tests.
Both baselines must generate theorems and pass MIR typing. Each total
function has a guard relaxation and a wrong result or state transition.
The probe checks the named postcondition or walk invariant, reports each
diagnostic on stderr and emits a hashed JSON receipt only on success.
