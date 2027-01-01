#!/usr/bin/env bash
set -euo pipefail
head_sha=${1:?candidate SHA required}
base_sha=${2:?base SHA required}
[[ "$head_sha" =~ ^[0-9a-f]{40}$ && "$base_sha" =~ ^[0-9a-f]{40}$ ]]
check_candidate() {
    local status_output revision
    revision=$(git rev-parse --verify HEAD) || return 1
    test "$revision" = "$head_sha" || return 1
    status_output=$(git status --porcelain --untracked-files=no) || return 1
    test -z "$status_output"
}
check_candidate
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
bun tools/ci/bitter-lesson.ts "$head_sha"
bun tools/ci/goal.ts workspace/harness-config/goal-contract.json
bun test tools/ci
bun test tools/proofs/mutation-gate.test.ts

for name in c01 c02; do
    dir="bench/$name-scorer"
    candidate_type=$(git ls-tree --format='%(objecttype)' "$head_sha" -- "$dir") || exit 1
    base_type=$(git ls-tree --format='%(objecttype)' "$base" -- "$dir") || exit 1
    if [[ "$candidate_type" = tree ]]; then
        for required in protocol.json score.ts score.test.ts; do
            test -f "$dir/$required"
        done
        if [[ "$name" = c02 ]]; then
            test -f "$dir/check.ts"
            test -f "$dir/check.test.ts"
        fi
        bun test "$dir"
        printf '%s scorer suite passed on %s\n' "$name" "$head_sha"
    elif [[ -n "$candidate_type" || -n "$base_type" ]]; then
        echo "Candidate removed or replaced the $name suite." >&2
        exit 1
    else
        printf '%s suite absent on both revisions. No scorer result.\n' "$name"
    fi
done

runner=bench/c01-runner/runner.test.ts
candidate_type=$(git ls-tree --format='%(objecttype)' "$head_sha" -- "$runner")
base_type=$(git ls-tree --format='%(objecttype)' "$base" -- "$runner")
if [[ "$candidate_type" = blob && -f "$runner" && ! -L "$runner" ]]; then
    bun test "$runner"
    printf 'c01 runner suite passed on %s\n' "$head_sha"
elif [[ -n "$candidate_type" || -n "$base_type" ]]; then
    echo "Candidate removed or replaced the c01 runner suite." >&2
    exit 1
fi
check_candidate
