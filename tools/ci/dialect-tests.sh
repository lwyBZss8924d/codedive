#!/usr/bin/env bash
# External syntax and unit checks for the Rust dialect. Product builds use Rattle.
set -euo pipefail
umask 077
unset CDPATH
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
toolchain=nightly-2025-09-03
if [[ $(uname -sm) == "Linux x86_64" ]]; then
    bash crates/codedive-sys/probe/dialect.sh "$scratch" "$toolchain"
fi
rustc "+$toolchain" --version
for unit in json message; do
    src=crates/codedive-$unit/src
    mkdir "$scratch/$unit"
    # The root directive selects the Rattle dialect. Keep every other line.
    grep -Fxq '#![dialect(Rust)]' "$src/lib.rt"
    for path in "$src"/*.rt; do
        module=$(basename "$path" .rt)
        sed '1{/^#!\[dialect(Rust)\]$/d;}' "$path" > "$scratch/$unit/$module.rs"
    done
    name=codedive_$unit
    args=(--edition 2024 --crate-name "$name" -D warnings "$scratch/$unit/lib.rs")
    if [[ "$unit" == message ]]; then
        args+=(--extern "codedive_json=$scratch/libcodedive_json.rlib")
    fi
    rustc "+$toolchain" "${args[@]}" --crate-type lib -o "$scratch/lib$name.rlib"
    rustc "+$toolchain" "${args[@]}" --test -o "$scratch/test-$unit"
    "$scratch/test-$unit" --nocapture
done
