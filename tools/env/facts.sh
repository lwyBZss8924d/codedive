#!/bin/bash
# Record the build environment and probe the actual workspace filesystem.
set -euo pipefail
export LC_ALL=C
WORK="${WORK-/work}"
[[ -n "$WORK" && -d "$WORK" ]]
date -u +'date %FT%TZ'
uname -srm
. /etc/os-release
libc=$(getconf GNU_LIBC_VERSION)
printf '%s, %s\n' "$PRETTY_NAME" "$libc"
lscpu | grep -E '^(Architecture|CPU\(s\)|On-line|Model name|Thread|Core|L[23])'
for f in avx2 bmi2 fma; do
  if grep -qw "$f" /proc/cpuinfo; then echo "$f yes"; else echo "$f NO"; fi
done
grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree)' /proc/meminfo
for f in cpu.max cpu.weight cpuset.cpus.effective memory.max memory.swap.max pids.max; do
  value=$(cat "/sys/fs/cgroup/$f" 2>/dev/null || echo '(not set)')
  echo "cgroup $f $value"
done
df -h -- "$WORK" | tail -n 1
probe=$(mktemp -- "$WORK/.case-probe.XXXXXX")
trap 'rm -f -- "$probe"' EXIT
if [[ "$probe" -ef "$WORK/.CASE-probe.${probe##*.}" ]]; then echo case-insensitive; else echo case-sensitive; fi
gcc --version | sed -n '1p'
ld --version | sed -n '1p'
bash --version | sed -n '1p'
git --version
bazel=$(command -v bazel)
digest=$(sha256sum -- "$bazel")
echo "bazelisk $digest"
