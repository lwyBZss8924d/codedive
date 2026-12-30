#!/usr/bin/env bash
# Standalone checks of a supplied executable. No provider or account required.
set -euo pipefail
umask 077
ulimit -c 0
if [[ $# -lt 1 || $# -gt 2 || ! -x "$1" ]]; then
    echo "usage: bash check.sh SYS_PROBE [--extended]" >&2
    exit 2
fi
probe=$(realpath "$1")
here=$(cd "$(dirname "$0")" && pwd -P)
run() { timeout --kill-after=6s 70s "$probe" "$@"; }

for test in smoke jobs readiness invalid quick-failure grace force historic live live-sub adoptees subreaper lifecycle streams delayed abandoned short; do
    run "$test"
done
(
    trap '' CHLD PIPE
    exec "$probe" smoke
)
if "$probe" --codedive-process-monitor 3<&-; then
    echo 'monitor started without its control socket' >&2
    exit 1
fi
bun "$here/tty-test.ts" "$probe"
if [[ $# -eq 2 ]]; then
    [[ $2 == --extended ]] || exit 2
    timeout --kill-after=6s 180s "$probe" failed-starts
    timeout --kill-after=6s 420s "$probe" repeat
    if command -v strace >/dev/null; then
        # Delay only the supervisor that escalates TERM to KILL.
        log=$(mktemp)
        trap 'rm -f -- "$log"' EXIT
        for test in delayed abandoned; do
            timeout --kill-after=6s 65s strace -f -e trace=kill,wait4 \
                -e inject=kill:delay_exit=10s:when=2 -o "$log" "$probe" "$test"
            grep -q 'DELAYED' "$log"
        done
    else
        echo "strace absent, delayed syscall injection skipped" >&2
    fi
fi
