#!/usr/bin/env bash
# External Rust dialect control. Never installed or used to build Codedive.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
if (( $# == 0 )); then
    scratch=$(mktemp -d)
    trap 'rm -rf -- "$scratch"' EXIT
    toolchain=nightly-2025-09-03
else
    scratch=${1:?}
    toolchain=${2:?}
fi
if [[ $(uname -sm) == "Linux x86_64" ]]; then
    bash abi-check.sh
    bash tty-abi-check.sh
fi
mkdir "$scratch/sys"
for source in src/*.rt; do
    name=$(basename "$source" .rt)
    sed '1{/^#!\[dialect(Rust)\]$/d;}' "$source" > "$scratch/sys/$name.rs"
done
args=(--edition 2024 -D warnings)
sed -E '/^#!\[dialect\(Rust\)\]$/d; /^ *#\[total\]$/d; /^ +ensures( [a-z_]+)? \{ .* \}$/d' \
    policy/src/lib.rt > "$scratch/sys_policy.rs"
policy=("${args[@]}" --crate-name codedive_sys_policy "$scratch/sys_policy.rs")
rustc "+$toolchain" "${policy[@]}" --crate-type lib -o "$scratch/libcodedive_sys_policy.rlib"
rustc "+$toolchain" "${policy[@]}" --test -o "$scratch/test-sys-policy"
"$scratch/test-sys-policy"
rustc "+$toolchain" "${args[@]}" --crate-name codedive_sys --crate-type lib \
    --extern "codedive_sys_policy=$scratch/libcodedive_sys_policy.rlib" \
    "$scratch/sys/lib.rs" -o "$scratch/libcodedive_sys.rlib"
if [[ $(uname -sm) != "Linux x86_64" ]]; then
    echo "Linux glibc probe requires Linux x86-64. System library compiled and policy tests passed."
    exit 0
fi
rustc "+$toolchain" "${args[@]}" --crate-name sys_probe --extern "codedive_sys=$scratch/libcodedive_sys.rlib" \
    -L "dependency=$scratch" "$scratch/sys/probe.rs" -o "$scratch/sys_probe"
bash probe/check.sh "$scratch/sys_probe"
