#!/bin/bash
# Offline script regression, inside the build container after stage 5.
# Use the installed compiler and substitute the Bazel commands and failing digest writer.
set -euo pipefail
umask 077
script=$(realpath -e -- "${BASH_SOURCE[0]}")
ready="${script%/*}/ready.sh"
export RATTLE="${RATTLE:-/work/rattle/rattle}"
RATTLE=$(realpath -e -- "$RATTLE")
root=$(mktemp -d -- /tmp/ready-test.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
cd -- "$root"
export WORK="$root/build area" OUT="$root/previous run" FAULT=
export OUTPUT_BASE="$WORK/bazel-home/product"
mkdir -p -- bin previous run "$OUT/smoke-src" "$WORK/rattle" "$WORK/bazel-home"
ln -s "$WORK" alias
printf 'keep\n' > sentinel
for path in previous/file run/file "$WORK/.CaseTest" "$OUT/other" "$OUT/smoke-src/file"; do
  cp sentinel "$path"
done
ln -s "$root/sentinel" "$OUT/facts.txt"
ln sentinel "$OUT/smoke.out"

cat > bin/bazel <<'BAZEL'
#!/bin/bash
set -euo pipefail
case "${!#}" in
  //tests/programs/cat) if [[ "$FAULT" == cat ]]; then echo wrong; else cat; fi ;;
  //tests/runner/stack:stack_test) [[ "$FAULT" != stack ]] ;;
  //:smoke)
    mkdir bazel-bin
    cp /bin/true bazel-bin/smoke
    printf 'codedive-smoke bytes=15 checksum=2836017767\n'
    if [[ "$FAULT" == extra ]]; then echo unexpected; fi ;;
  shutdown) exit 0 ;;
  *) exit 2 ;;
esac
BAZEL
cat > bin/sha256sum <<'DIGEST'
#!/bin/bash
set -eu
if [[ "$FAULT" == digest && "$#" == 5 && "$1" == -- ]]; then
  /usr/bin/sha256sum "$@"
  exit 1
fi
exec /usr/bin/sha256sum "$@"
DIGEST
chmod +x bin/bazel bin/sha256sum
export PATH="$root/bin:$PATH"
bash "$ready" > baseline
[[ $(grep -c '^PASS ' baseline) == 4 ]]
sha256sum --check --status "$OUT/sha256.txt"
grep -qx keep sentinel
for path in previous/file run/file "$WORK/.CaseTest" "$OUT/other" "$OUT/smoke-src/file"; do
  cmp -s sentinel "$path"
done

reject() {
  local expected=$1
  shift
  if env "$@" bash "$ready" > result 2>&1; then echo "unexpected success: $*" >&2; exit 1; fi
  grep -q "^FAIL $expected" result || { cat result >&2; exit 1; }
  if grep -q '^PASS ' result; then exit 1; fi
}
cp sentinel "$WORK/sha256.txt"
reject 'empty path' OUT=
for unsafe in / . .. "$root" "$WORK" "$WORK/rattle" "$WORK/bazel-home/x" alias/rattle/child; do
  reject 'unsafe OUT' "OUT=$unsafe"
  cmp -s sentinel "$WORK/sha256.txt"
done
mkdir no-repo
reject 'missing Rattle checkout' "RATTLE=$root/no-repo"
git init -q wrong
git -C wrong -c user.name=Test -c user.email=test@example.invalid commit -q --allow-empty -m wrong
reject compiler "RATTLE=$root/wrong"
grep -qx 'FAIL wrong Rattle revision' result
git init -q copy
git -C "$RATTLE" rev-parse --path-format=absolute --git-path objects > copy/.git/objects/info/alternates
git -C copy update-ref HEAD "$(git -C "$RATTLE" rev-parse HEAD)"
mkdir -p copy/rattle/build/rattle
reject compiler "RATTLE=$root/copy/rattle"
grep -qx 'FAIL missing compiler executable' result
reject cat FAULT=cat
reject stack_test FAULT=stack
reject smoke FAULT=extra
reject digests FAULT=digest
[[ ! -e "$OUT/sha256.txt" ]]
echo 'Readiness regression checks passed.'
