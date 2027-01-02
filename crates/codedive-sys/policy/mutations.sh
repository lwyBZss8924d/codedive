#!/usr/bin/env bash
# Run from the checkout with: UNIT STAGE5 CONTRACTS CHECKED_LOGIC FRESH_OUTPUT
# followed by the same --logic-hashes and --logic pairs used to check core.
set -euo pipefail
umask 077
export LC_ALL=C
repo=$(cd "$(dirname "$0")/../../.." && pwd)
unit=$1
stage=$(realpath -e "$2")
contracts=$(realpath -e "$3")
logic=$(realpath -e "$4")
mkdir "$5"
out=$(realpath -e "$5")
shift 5
dir=$repo/crates/codedive-$unit
name=codedive_${unit}_policy
libs=core,os,access,global,alloc,heap,std
case $unit in
    tls) dir+=/policy; expected=4 ;;
    sys) dir+=/policy; expected=26 ;;
    json) name=codedive_json; expected=8 ;;
    *) exit 2 ;;
esac
cd "$out"
inputs=()
for lib in core std; do
    inputs+=(--interface "$stage/$lib.interface" --codegen-interface "$stage/$lib.codegen-interface")
done
check=(--checked-logic "$logic" --untracked)
for lib in ${libs//,/ }; do check+=(--contracts "$contracts/$lib.contracts"); done
while (( $# )); do
    case $1 in --logic-hashes|--logic) check+=("$1" "$2");; *) exit 2;; esac
    shift 2
done
args=("${check[@]}" --library-crates "$libs" "${inputs[@]}")
proof=(--antt "Lib.antt=$dir/proofs/Lib.antt")
if [[ -f $dir/proofs/Invariants.antt ]]; then proof+=(--antt "Invariants.antt=$dir/proofs/Invariants.antt"); fi
run() {
    local action=$1 output=$2
    shift 2
    timeout 240 "$stage/rattle" "$action" --crate-name "$name" --threads 2 --output "$output" "$@"
}
compile() {
    local d=$1 file
    mkdir "$d/rust"
    for file in "$d"/src/*.rt; do
        sed -E '/^#!\[dialect\(Rust\)\]$/d; /^ *#\[total\]$/d; /^ +ensures( [a-z_]+)? \{ .* \}$/d' \
            "$file" > "$d/rust/$(basename "$file" .rt).rs"
    done
    rustc +nightly-2025-09-03 --edition=2024 -D warnings --crate-name "$name" --crate-type lib \
        --emit=metadata "$d/rust/lib.rs" -o "$d/lib.rmeta"
    run bodies "$d/lib.rtb" "${inputs[@]}" "$d/src/lib.rt"
    test -s "$d/lib.rmeta" && test -s "$d/lib.rtb"
}

sha256sum "$stage/rattle" "$contracts"/{core,os,access,global,alloc,heap,std}.contracts "$logic/libraries" \
    "$dir"/{BUILD.bazel,src/*.rt,specs/*.antt,proofs/*.antt,mutations.tsv} \
    "$repo/crates/codedive-sys/policy/mutations.sh" > inputs.sha256
cp -R "$dir/src" .
compile .
run contracts lib.contracts "${args[@]}" --antt "Lib.antt=$dir/specs/Lib.antt" src/lib.rt
args+=(--contracts "$out/lib.contracts" "${proof[@]}")
run theorem lib.theorem "${args[@]}" src/lib.rt
run typing lib.typing "${check[@]}" "$out/lib.theorem"
test -s lib.typing

count=0
while IFS=$'\t' read -r fn polarity old new; do
    [[ $fn =~ ^[a-z_]+$ && $polarity =~ ^(guard|result)$ && -n $old && -n $new && $old != "$new" ]]
    d=$fn-$polarity
    mkdir "$d"
    cp -R src "$d/"
    awk -v fn="$fn" -v old="$old" -v new="$new" '
        /^(pub )?fn / { target = $0 ~ ("^(pub )?fn " fn "[(]") }
        /^\{$/ && target { body = 1 }
        /^}/ { body = target = 0 }
        body && (pos = index($0, old)) {
            $0 = substr($0, 1, pos - 1) new substr($0, pos + length(old))
            changes++
        }
        { print }
        END { if (changes != 1) exit 1 }
    ' src/lib.rt > "$d/src/lib.rt"
    compile "$d"
    log=$d/refusal.log
    rc=0
    run theorem "$d/lib.theorem" "${args[@]}" "$d/src/lib.rt" > "$log" 2>&1 || rc=$?
    [[ $rc == 1 && ! -e $d/lib.theorem ]]
    grep -Fxq "error: \`$fn\` has goals that its tactic doesn't prove" "$log"
    grep -Eq "^    goal returns[^:]*: .*specs\\.$fn " "$log"
    grep -Fxq 'found 1 error' "$log"
    if grep -Eqi 'out of memory|timed out|step limit|resource limit|broke off|stopped at its own limit|panic' "$log"; then exit 1; fi
    echo "$name $fn $polarity refused on returns"
    sha256sum "$d"/{src/lib.rt,lib.rmeta,lib.rtb,refusal.log} >> cases.sha256
    count=$((count + 1))
done < "$dir/mutations.tsv"
test "$count" = "$expected"
awk '{ seen[$1]++ } END { for (fn in seen) if (seen[fn] != 2) exit 1 }' "$dir/mutations.tsv"
sha256sum --check --quiet inputs.sha256
sha256sum inputs.sha256 lib.{contracts,theorem,typing} cases.sha256 > receipt.sha256
echo "$name $count/$expected refused"
