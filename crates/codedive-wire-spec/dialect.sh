#!/usr/bin/env bash
# Syntax and behavior control only. The unmodified Rattle source goes to Bazel.
set -euo pipefail
cd "$(dirname "$0")"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
sed -E '/^#!\[(dialect|targets)\(/d; /^ghost /d; /^#\[total\]$/d; /^    ensures /d' src/lib.rt > "$scratch/lib.rs"
cp src/tests.rt "$scratch/tests.rs"
rustc +nightly-2025-09-03 --edition=2024 -D warnings --test "$scratch/lib.rs" -o "$scratch/tests"
"$scratch/tests"
