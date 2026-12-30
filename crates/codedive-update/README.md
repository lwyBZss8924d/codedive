# Signed local updates

`codedive_update::update` and `update_probe` implement the local archive,
check and rollback operations. The probe exercises the session protocol with
a held text task. It needs no provider, network service or account. The main
CLI and daemon can use the library without adding a publisher to this crate.

## Release format

The installation owner provisions a private mode-0700 directory on a local
filesystem and pins the signer's **raw 32-byte Ed25519 public key** there as
`publisher.pub`. The root and its parents are trusted. The probe takes the
root from `CODEDIVE_UPDATE_ROOT`. Keep the root short enough for local Unix
socket paths. Only the owner may change installation files or the trust key.

One archive carries exactly one executable, in this byte order.

| Field | Encoding |
| --- | --- |
| Header | ASCII `codedive-update-v1 VERSION` followed by LF, at most 96 bytes including LF |
| Digest | 32 raw bytes of SHA-256 over the executable |
| Signature | 64 raw bytes of Ed25519 over the header (including LF) followed by the raw digest |
| Executable | All remaining bytes, up to 128 MiB |

Versions use one or more ASCII letters, digits, dots, plus signs, underscores
or hyphens. No archive field supplies a filesystem path. The public key comes
only from the installation. The hash and signature algorithms follow
[FIPS 180-4](https://csrc.nist.gov/pubs/fips/180-4/upd1/final) and
[RFC 8032 §5.1](https://www.rfc-editor.org/rfc/rfc8032.html#section-5.1).
Verification requires canonical encodings, a nonidentity prime-order public
key and the uncofactored equation. Arithmetic here handles public data only.

`update --archive FILE --check` verifies the candidate. `update --check`
verifies the active generation. Both print the signed version without
staging or draining. `update --archive FILE` can also bootstrap an empty
installation. The owner chooses the release source and any version policy.
An older signed archive can be selected explicitly.

## Switch and recovery

A single writer holds the installation directory lock. It verifies the archive
in memory and writes the executable and signed manifest under a directory
named by the manifest digest. It syncs the files, the directory and the
previous generation ID before staging a relative launcher link. It drains
active owners, compares the staged bytes again and renames the link over
`codedive` on the same filesystem. It then checks the selected link and syncs
the root. No live executable is overwritten.

After an interrupted replacement, launch `$CODEDIVE_UPDATE_ROOT/codedive`.
The old or new link is authoritative. A stale `.next` never selects a release.
A retry can complete a partial stage. A mismatching completed stage is
refused. `update --rollback` verifies the prior release and runs the same
switch in reverse. Both generations remain available. A failure after
rename can mean the new generation is already live. Use `update --check`
before deciding what to do next.

The owner must supply runnable binaries. Linux checks the x86-64 ELF header
and the executable mapping of its entry point. The Darwin dialect test uses
a Mach-O header check. Only running the program tests its behavior.
`--version` reads the signed installation of the executing probe, including
when the launcher has moved.

## Session contract

`Turn::open` serializes admission with updates and holds a per-turn lease.
The caller polls `requested` at a safe boundary after settling external effects.
Stop serving the old screen before calling `stop`. A streaming turn persists
`to be continued` once. The worker releases its lease before acknowledging
the drain and waits for the installation lock to clear. An unacknowledged
owner or a still-held lease aborts activation. The updater never kills workers.

The existing supervisor must relaunch a worker exiting with status 75 through
the current launcher with the same turn ID. The successor loads its task,
resumes a marked turn and persists one answer. A screen retries the local
socket automatically. The probe uses a deterministic string reversal as its
task. Its worker and screen have 60-second test deadlines.

## Offline Row 50

Build `//crates/codedive-update:update_policy` and
`//crates/codedive-update:update_probe`. Run
`bazel test //crates/codedive-update:update_test`. For this Bash example set
`OLD` and `NEW` to two absolute probe paths, for example builds with different
optimization settings. Node generates ephemeral test signatures in memory.
The shell supplies the supervisor restart loop.

```bash
set -euo pipefail
scratch=$(mktemp -d /tmp/update.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
export CODEDIVE_UPDATE_ROOT="$scratch"
node --input-type=module - "$OLD" "$NEW" <<'JS'
import {generateKeyPairSync, createHash, sign} from 'node:crypto'
import {readFileSync, writeFileSync} from 'node:fs'
const root = process.env.CODEDIVE_UPDATE_ROOT
const {publicKey, privateKey} = generateKeyPairSync('ed25519')
const key = publicKey.export({format:'der', type:'spki'}).subarray(-32)
writeFileSync(root + '/publisher.pub', key)
for (const [version, file] of [['1.0.0', process.argv[2]], ['2.0.0', process.argv[3]]]) {
  const program = readFileSync(file)
  const header = Buffer.from('codedive-update-v1 ' + version + '\n')
  const digest = createHash('sha256').update(program).digest()
  const message = Buffer.concat([header, digest])
  const archive = Buffer.concat([message, sign(null, message, privateKey), program])
  writeFileSync(root + '/' + version, archive)
  archive[archive.length - 1] ^= 1
  writeFileSync(root + '/bad', archive)
}
JS
app="$scratch/codedive"
"$OLD" update --archive "$scratch/1.0.0"
(
  rc=0
  "$app" worker example hello || rc=$?
  test "$rc" = 75
  exec "$app" worker example
) &
supervisor=$!
"$app" screen example </dev/null >"$scratch/screen" &
display=$!
for i in {1..500}; do
  if grep -q '^Hold 1.0.0' "$scratch/screen"; then break; fi
  sleep 0.02
done
grep -Fx 'Hold 1.0.0' "$scratch/screen"
"$app" update --archive "$scratch/2.0.0" --check
if "$app" update --archive "$scratch/bad"; then exit 1; fi
test "$("$app" --version)" = 1.0.0
"$app" update --archive "$scratch/2.0.0"
wait "$supervisor"
wait "$display"
grep -Fx 'Reconnected' "$scratch/screen"
grep -Fx 'Answer 2.0.0 olleh' "$scratch/screen"
grep -Fx 'to be continued' "$scratch/turn-example/cutoff"
test "$("$app" --version)" = 2.0.0
"$app" update --rollback
test "$("$app" --version)" = 1.0.0
```

For the crash check, pause a disposable worker during Hold. Kill only the
updater while `.next` exists and the worker has yet to acknowledge. Launch
`codedive --version` and check the old version. Resume the worker and repeat
with a kill on the first observed link replacement. Check the new version.

AnTT proves the admission decision given the two verification results,
the launcher selection on each side of one atomic rename, and the
idempotent cutoff decision. The assumptions include the verifier outputs,
valid releases, a private root and atomic same-filesystem rename. The
cryptographic implementation, filesystem, process supervisor and screen
transport also need executable checks.
