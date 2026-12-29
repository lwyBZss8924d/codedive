#!/bin/sh
# A disposable compiler checkout exercises real Git. The Bazel recorder
# captures the effective command line without downloading or building.
set -eu
umask 077
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
tools=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
scratch=$(mktemp -d)
trap 'rm -r -- "$scratch"' EXIT
root="$scratch/project"
checkout="$scratch/compiler checkout"
cli="$root/workspace/harness-tooling/repo-harness-cli"
mkdir -p "$(dirname "$cli")" "$checkout/rattle/build" "$scratch/bin"
cp "$tools/repo-harness-cli" "$cli"
git init -q --template= "$checkout"
printf 'module(name = "rattle")\n' > "$checkout/rattle/MODULE.bazel"
git -C "$checkout" add rattle/MODULE.bazel
tree=$(git -C "$checkout" write-tree)
pin=$(git -C "$checkout" -c user.name=Fixture -c user.email=test@example.org commit-tree "$tree" -m fixture)
git -C "$checkout" update-ref HEAD "$pin"
printf 'RATTLE_COMMIT = "%s"\n' "$pin" > "$root/MODULE.bazel"
: > "$checkout/rattle/build/rattle"
chmod +x "$checkout/rattle/build/rattle"
cat > "$scratch/bin/bazel" <<'RECORDER'
#!/bin/sh
set -eu
test "$USE_BAZEL_VERSION" = 9.3.1
printf '%s\n' "$@" > "$BAZEL_RECORD"
RECORDER
chmod +x "$scratch/bin/bazel"
export RATTLE_ROOT="$checkout" BAZEL_RECORD="$scratch/argv" PATH="$scratch/bin:$PATH"
failures=0
must_reject() {
    label=$1
    shift
    : > "$BAZEL_RECORD"
    if "$@" > "$scratch/out" 2> "$scratch/err" || [ -s "$BAZEL_RECORD" ] || [ -s "$scratch/out" ]; then
        echo "FAIL $label" >&2
        failures=$((failures + 1))
    else
        echo "PASS $label"
    fi
}

revision=$("$cli" verify-rattle)
test "$revision" = "$pin"
echo "PASS clean compiler checkout"
echo '# modified' >> "$checkout/rattle/MODULE.bazel"
must_reject "tracked change" "$cli" verify-rattle
git -C "$checkout" restore --worktree rattle/MODULE.bazel
printf 'invalid index\n' > "$scratch/bad-index"
must_reject "unreadable Git status" env GIT_INDEX_FILE="$scratch/bad-index" "$cli" verify-rattle
must_reject "failed status before build" env GIT_INDEX_FILE="$scratch/bad-index" "$cli" bazel build //:codedive
must_reject "joined Rattle override" "$cli" bazel build //:codedive --override_module=rattle=other
must_reject "split Rattle override" "$cli" bazel test --override_module rattle=other //...
must_reject "empty Rattle override" "$cli" bazel build --override_module=rattle= //:codedive
must_reject "startup option as command" "$cli" bazel --override_module=rattle=other build

physical=$(CDPATH= cd -- "$checkout" && pwd -P)
"$cli" bazel build //:codedive --override_module=other=local
printf '%s\n' build //:codedive --override_module=other=local "--override_module=rattle=$physical/rattle" > "$scratch/expected"
cmp "$scratch/expected" "$BAZEL_RECORD" || failures=$((failures + 1))
"$cli" bazel run //:codedive -- 'two words' '' '--override_module=rattle=program-argument'
printf '%s\n' run //:codedive "--override_module=rattle=$physical/rattle" -- 'two words' '' '--override_module=rattle=program-argument' > "$scratch/expected"
cmp "$scratch/expected" "$BAZEL_RECORD" || failures=$((failures + 1))
test "$failures" = 0
echo "PASS pinned module, other modules and literal program arguments"
