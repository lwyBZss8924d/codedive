#!/usr/bin/env bash
# Replay one family's mutations with the pinned Stage-5 compiler and its checked core.
# Arguments: policy directory, stage5 directory, core.contracts, checked logic,
# new output directory, then the same --logic-hashes and --logic pairs used for core.
set -euo pipefail
umask 077
export LC_ALL=C
policy=$(realpath -e "$1")
stage=$(realpath -e "$2")
core=$(realpath -e "$3")
logic=$(realpath -e "$4")
mkdir "$5"
out=$(realpath -e "$5")
shift 5
contracts=("$core")
libs=core
name=$(sed -n 's/^    name = "\(codedive_[a-z]*_policy\)",$/\1/p' "$policy/BUILD.bazel")
case $name in
    codedive_mcp_policy) expected=20 ;;
    codedive_settings_policy)
        expected=42
        # It builds texts. Bazel keeps each library in its own folder beside core.
        for lib in os access global alloc heap std; do
            contracts+=("$(dirname "$core")/../$lib/$lib.contracts")
            libs+=,$lib
        done ;;
    *) exit 2 ;;
esac
compiler=$stage/rattle
source_rt=$policy/src/lib.rt
spec=$policy/specs/Lib.antt
proof=("$policy"/proofs/*.antt)
matrix=$policy/mutations.tsv
check=(--checked-logic "$logic" --untracked)
for file in "${contracts[@]}"; do check+=(--contracts "$file"); done
while (( $# )); do
    case $1 in --logic-hashes|--logic) check+=("$1" "$2");; *) exit 2;; esac
    shift 2
done
inputs=(--interface "$stage/core.interface" --codegen-interface "$stage/core.codegen-interface")
if [[ $libs == *,std ]]; then
    inputs+=(--interface "$stage/std.interface" --codegen-interface "$stage/std.codegen-interface")
fi
run() {
    local step=$1 output=$2
    shift 2
    timeout 180 "$compiler" "$step" --crate-name "$name" --output "$output" "$@"
}
dialect() {
    sed -E '/^#!\[dialect\(Rust\)\]$/d; /^#\[total\]$/d; /^ +ensures \{ .* \}$/d' "$1" > "$2/lib.rs"
    rustc +nightly-2025-09-03 --edition=2024 -D warnings --crate-type lib --emit=metadata \
        --crate-name "$name" "$2/lib.rs" -o "$2/lib.rmeta"
    run bodies "$2/lib.rtb" "${inputs[@]}" "$1"
    test -s "$2/lib.rtb"
}
sha256sum "$compiler" "${contracts[@]}" "$logic/libraries" "$source_rt" "$spec" "${proof[@]}" "$matrix" "$0" > "$out/inputs.sha256"
dialect "$source_rt" "$out"
args=("${check[@]}" --library-crates "$libs" "${inputs[@]}")
run contracts "$out/lib.contracts" "${args[@]}" --antt "Lib.antt=$spec" "$source_rt"
args+=(--contracts "$out/lib.contracts")
for file in "${proof[@]}"; do args+=(--antt "${file##*/}=$file"); done
run theorem "$out/lib.theorem" "${args[@]}" "$source_rt"
run typing "$out/lib.typing" "${check[@]}" "$out/lib.theorem"
test -s "$out/lib.typing"
echo "$name baseline proved and typed"

# Only the body of the named function can change. Keep its exact baseline contracts.
count=0
while IFS=$'\t' read -r fn polarity before after; do
    [[ $fn =~ ^[a-z_]+$ && $polarity =~ ^(guard|result)$ && -n $before && -n $after && $before != "$after" ]]
    case_dir=$out/$fn-$polarity
    mkdir "$case_dir"
    awk -v fn="$fn" -v old="$before" -v new="$after" '
        /^pub fn / { target = ($3 ~ ("^" fn "[(<]")) }
        /^\{$/ && target { body = 1 }
        /^\}/ { body = target = 0 }
        body && (pos = index($0, old)) {
            $0 = substr($0, 1, pos - 1) new substr($0, pos + length(old))
            changes++
        }
        { print }
        END { if (changes != 1) exit 1 }
    ' "$source_rt" > "$case_dir/lib.rt"
    dialect "$case_dir/lib.rt" "$case_dir"
    log=$case_dir/refusal.log
    code=0
    run theorem "$case_dir/lib.theorem" "${args[@]}" "$case_dir/lib.rt" > "$log" 2>&1 || code=$?
    if [[ $code != 1 || -e $case_dir/lib.theorem ]] ||
        ! grep -Fxq "error: \`$fn\` has goals that its tactic doesn't prove" "$log" ||
        ! grep -Eq "^    goal returns[^:]*: .*specs\\.$fn " "$log" ||
        ! grep -Fxq 'found 1 error' "$log" ||
        grep -Eqi 'resource limit|out of memory|timed out|step limit|broke off|stopped at its own limit' "$log"; then
        echo "Unexpected theorem outcome for $fn-$polarity (exit $code)" >&2
        head -50 "$log" >&2
        exit 1
    fi
    echo "$name $fn $polarity refused on returns"
    sha256sum "$case_dir"/{lib.rt,lib.rmeta,lib.rtb,refusal.log} >> "$out/cases.sha256"
    count=$((count + 1))
done < "$matrix"
test "$count" -eq "$expected"
awk '{ seen[$1]++ } END { for (fn in seen) if (seen[fn] != 2) exit 1 }' "$matrix"
sha256sum --check --quiet "$out/inputs.sha256"
sha256sum "$out"/{inputs.sha256,lib.contracts,lib.theorem,lib.typing,cases.sha256} > "$out/receipt.sha256"
echo "$name $count/$expected refused"
