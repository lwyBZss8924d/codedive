#!/usr/bin/env bash
# External Rust dialect control. Never installed or used to build Codedive.
set -euo pipefail
cd "$(dirname "$0")/.."
scratch=$1
toolchain=$2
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
rustc "+$toolchain" "${args[@]}" --crate-name codedive_sys --crate-type lib \
    "$scratch/sys/lib.rs" -o "$scratch/libcodedive_sys.rlib"
if [[ $(uname -sm) != "Linux x86_64" ]]; then
    echo "Linux glibc probe requires Linux x86-64. Type-checking only the system library here."
    exit 0
fi
rustc "+$toolchain" "${args[@]}" --crate-name sys_probe --extern "codedive_sys=$scratch/libcodedive_sys.rlib" \
    "$scratch/sys/probe.rs" -o "$scratch/sys_probe"
bash probe/check.sh "$scratch/sys_probe"
