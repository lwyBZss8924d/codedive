#!/bin/bash
# Runs the steps of rattle/bootstrap.sh in the same order, but keeps each finished stage, so that a stopped run can go on.
# Upstream's script deletes every stage first. Usage: bootstrap.sh RATTLE_FOLDER [LAST_STAGE]
set -euo pipefail
cd "$1"
last=${2:-5}
source bootstrap/steps.sh
export ANTT_CACHE_DIR=$PWD/build/stage1/antt-cache

stage0() { build_antt; generate_sources; bootstrap/mounts/generate.sh; }
stage1() {
  # Upstream writes a module and then lists it. A stop in between leaves it unlisted, and the next run would fail.
  local src=build/stage1/bootstrap.work/src
  if [ -e $src/Lib.antt ]; then
    comm -23 <(ls $src | sed -n 's/\.antt$//p' | grep -vx Lib | sed 's/^/pub mod /' | sort) <(sort -u $src/Lib.antt) > $src/../unlisted
    cat $src/../unlisted >> $src/Lib.antt
  fi
  compile_with_antt build/stage1/bootstrap
}
stage2() {
  compile_with_prover build/stage1/bootstrap build/stage2
  build_image
  link build/stage1/bootstrap build/stage2 rattle --image $image
}
stage3() { optimize build/stage2/rattle build/stage3; link build/stage2/rattle build/stage3 rattle --image $image; }
o3() {
  optimize build/stage$(($1 - 1))/rattle build/stage$1 -O3 --profile compiler/cli/rattle/profile.txt
  link build/stage$(($1 - 1))/rattle build/stage$1 rattle --image $image
}
stage4() { o3 4; }
stage5() { o3 5; }

for ((n = 0; n <= last; n++)); do
  [ ! -e build/stage$n.done ] || continue
  free=$(df --output=avail -BG . | tail -1 | tr -dc 0-9)
  [ "$free" -ge 12 ] || { echo "error: only $free GiB free, so stage $n does not start" >&2; exit 1; }
  # Stage 1 resumes from its own work folder. The others start clean.
  [ $n -le 1 ] || rm -rf build/stage$n
  mkdir -p build/stage$n
  echo "$(date -u +%FT%TZ) stage $n starts, $free GiB free"
  stage$n
  touch build/stage$n.done
  echo "$(date -u +%FT%TZ) stage $n is done"
done
[ "$last" -ge 5 ] || exit 0
diff --recursive --brief build/stage4 build/stage5
install build/stage5/rattle build/rattle
echo "Stages 4 and 5 are equal."
sha256sum build/rattle
