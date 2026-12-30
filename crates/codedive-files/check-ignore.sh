#!/usr/bin/env bash
# Usage: bash check-ignore.sh /absolute/path/to/files_test
set -euo pipefail
test "$#" -gt 0
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
(
    cd "$tmp"
    export LC_ALL=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
    git init -q --template=
    for n in {1..255}; do
        if (( n != 47 )); then printf 'x%b.txt\0' "\\0$(printf '%03o' "$n")"; fi
    done > names
    printf 'foo.txt\0a\0b\0!\0\200\0f]\0' >> names
    patterns=()
    for class in alnum alpha blank cntrl digit graph lower print punct space upper xdigit ascii word unknown foo_bar; do
        patterns+=("x[[:$class:]].txt" "x[![:$class:]].txt")
    done
    patterns+=('[[:ascii:]]*.txt' '[![:ascii:]]' '[a[:ascii:]b]' '[[:foo_bar:]]')
    for i in "${!patterns[@]}"; do
        pattern=${patterns[i]}
        printf '%s\n' "$pattern" > .gitignore
        git -c core.ignoreCase=false -c core.excludesFile=/dev/null check-ignore --no-index -z --stdin \
            < names > "$i" || test "$?" = 1
    done
    printf '%s\n' "${patterns[@]}" > patterns
)
CODEDIVE_GIT_ORACLE="$tmp" "$@" | tee "$tmp/result"
grep -q 'git check-ignore comparisons passed' "$tmp/result"
