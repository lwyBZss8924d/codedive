#!/usr/bin/env bash
set -euo pipefail
head_sha=${1:?candidate SHA required}
base_sha=${2:?base SHA required}
[[ "$head_sha" =~ ^[0-9a-f]{40}$ && "$base_sha" =~ ^[0-9a-f]{40}$ ]]
test "$(git rev-parse --verify HEAD)" = "$head_sha"
test -z "$(git status --porcelain --untracked-files=no)"
test "$(bun --version)" = 1.3.14

if [[ "$base_sha" = 0000000000000000000000000000000000000000 ]]; then
    base=$(git hash-object -t tree /dev/null)
else
    base=$(git merge-base "$base_sha" "$head_sha")
fi
git diff --no-ext-diff --check "$base" "$head_sha" >/dev/null || {
    echo "Candidate diff failed whitespace or merge marker checks." >&2
    exit 1
}
bun tools/ci/public.ts "$head_sha"
bun tools/ci/goal.ts workspace/harness-config/goal-contract.json
bun test tools/ci

for name in c01 c02; do
    dir="bench/$name-scorer"
    if git cat-file -e "$head_sha:$dir" 2>/dev/null; then
        for required in protocol.json score.ts score.test.ts; do
            test -f "$dir/$required"
        done
        if [[ "$name" = c02 ]]; then
            test -f "$dir/check.ts"
            test -f "$dir/check.test.ts"
        fi
        bun test "$dir"
        printf '%s scorer suite passed on %s\n' "$name" "$head_sha"
    elif git cat-file -e "$base:$dir" 2>/dev/null; then
        echo "Candidate removed the $name suite." >&2
        exit 1
    else
        printf '%s suite absent on both revisions. No scorer result.\n' "$name"
    fi
done
test "$(git rev-parse --verify HEAD)" = "$head_sha"
test -z "$(git status --porcelain --untracked-files=no)"
