#!/bin/bash
# Run inside the build container. Only publish a digest manifest for a complete run.
set -euo pipefail
umask 077
pin=3237c1496bb7566637d2bacf51c67d8c984d4e56
compiler_sha=f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0
script=$(realpath -e -- "${BASH_SOURCE[0]}")
env_dir="${script%/*}"
reject() { printf 'FAIL %s\n' "$1" >&2; exit 1; }
canonical() {
  local path
  [[ -n "$1" ]] || reject "empty path"
  IFS= read -r -d '' path < <(realpath -zm -- "$1") || reject "invalid path"
  [[ ! "$path" =~ [[:cntrl:]] ]] || reject "invalid path"
  printf '%s\n' "$path"
}
inside() { [[ "$2" == / || "$1" == "$2" || "$1" == "$2/"* ]]; }
protect() {
  if inside "$OUT" "$1" || inside "$1" "$OUT"; then reject "unsafe OUT"; fi
}

WORK=$(canonical "${WORK-/work}")
[[ -d "$WORK" && "$WORK" != / ]] || reject "invalid WORK"
OUT="${OUT-$WORK/ready}"
[[ ! "$OUT" =~ (^|/)\.\.?/*$ ]] || reject "unsafe OUT"
OUT=$(canonical "$OUT")
if [[ "$OUT" == / ]] || inside "$WORK" "$OUT"; then reject "unsafe OUT"; fi
RATTLE=$(canonical "${RATTLE-$WORK/rattle/rattle}")
COMPILER="$RATTLE/build/rattle"
HOME=$(canonical "$WORK/bazel-home")
base=$(canonical "${OUTPUT_BASE-$HOME/product}")
export WORK HOME
source_root=$(canonical "$WORK/rattle")
protect "$source_root"
protect "$HOME"
protect "$base"
protect "$RATTLE"
protect "$env_dir"
RATTLE_REPO=$(git -C "$RATTLE" rev-parse --show-toplevel) || reject "missing Rattle checkout"
protect "$RATTLE_REPO"

mkdir -p -- "$OUT" "$HOME"
# Leave unknown files and directories alone. Replace output names, never write through old links.
rm -f -- "$OUT/sha256.txt" "$OUT/digests.txt"
scratch=$(mktemp -d -- /tmp/codedive-ready.XXXXXXXX)
stage=facts
server=
startup=()
exec 3>&2
shutdown() {
  (cd -- "$server" && bazel "${startup[@]}" shutdown)
  server=
}
finish() {
  local status=$?
  exec >&3 2>&3
  if ((status)); then
    printf 'FAIL %s\n' "$stage" >&2
    if [[ -f "$scratch/$stage.log" ]]; then tail -n 8 -- "$scratch/$stage.log" >&2; fi
    if [[ -n "$server" ]]; then shutdown || :; fi
  fi
  rm -rf -- "$scratch"
  exit "$status"
}
trap finish EXIT
options=("--jobs=${JOBS:-2}" "--local_resources=memory=${RAM_MB:-7000}")
compiler() {
  local revision digest
  revision=$(git -C "$RATTLE_REPO" rev-parse --verify 'HEAD^{commit}')
  [[ "$revision" == "$pin" ]] || reject "wrong Rattle revision"
  printf '%s\n' "$revision" > "$scratch/rattle-commit.txt"
  [[ -f "$COMPILER" && -x "$COMPILER" ]] || reject "missing compiler executable"
  digest=$(sha256sum < "$COMPILER")
  [[ "${digest%% *}" == "$compiler_sha" ]] || reject "wrong compiler digest"
  # This revision supports --help, but exits 1 for --version.
  "$COMPILER" --help
}
cat_exact() {
  server="$RATTLE"
  printf 'codedive-smoke\n' > "$scratch/in"
  (cd -- "$RATTLE" && bazel run "${options[@]}" //tests/programs/cat < "$scratch/in" > "$scratch/cat.out")
  cmp -s -- "$scratch/in" "$scratch/cat.out"
}
stack_test() {
  (cd -- "$RATTLE" && bazel test "${options[@]}" //tests/runner/stack:stack_test)
  shutdown
}
smoke() {
  cp -R -- "$env_dir/smoke" "$scratch/smoke-src"
  server="$scratch/smoke-src"
  startup=("--output_base=$base")
  (cd -- "$server" && bazel "${startup[@]}" run "${options[@]}" "--override_module=rattle=$RATTLE" //:smoke \
    < "$scratch/in" > "$scratch/smoke.out")
  printf 'codedive-smoke bytes=15 checksum=2836017767\n' > "$scratch/expected"
  cmp -s -- "$scratch/expected" "$scratch/smoke.out"
  cp -L -- "$server/bazel-bin/smoke" "$scratch/smoke"
  [[ -s "$scratch/smoke" ]]
  shutdown
}
passes=()
check() {
  stage=$1
  local start=$SECONDS
  # Calling a function in an if condition disables errexit throughout the function.
  "$2" > "$scratch/$stage.log" 2>&1
  passes+=("PASS $stage $((SECONDS - start))s")
}
bash "$env_dir/facts.sh" > "$scratch/facts.txt"
check compiler compiler
check cat cat_exact
check stack_test stack_test
check smoke smoke
stage=digests
for file in facts.txt rattle-commit.txt compiler.log cat.log stack_test.log smoke.log in cat.out smoke.out smoke; do
  mv -fT -- "$scratch/$file" "$OUT/$file"
done
sha256sum -- "$COMPILER" "$OUT/cat.out" "$OUT/smoke" "$OUT/smoke.out" > "$scratch/sha256.txt"
[[ -s "$scratch/sha256.txt" && "$(wc -l < "$scratch/sha256.txt")" == 4 ]]
sha256sum --check --strict --status -- "$scratch/sha256.txt"
cp -- "$scratch/sha256.txt" "$scratch/digests.txt"
mv -fT -- "$scratch/digests.txt" "$OUT/digests.txt"
mv -fT -- "$scratch/sha256.txt" "$OUT/sha256.txt"
[[ -s "$OUT/sha256.txt" ]]
printf '%s\n' "${passes[@]}"
cat -- "$OUT/sha256.txt"
