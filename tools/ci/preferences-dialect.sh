#!/usr/bin/env bash
# External controls for the CLI dependencies with nonstandard crate roots.
set -euo pipefail
scratch=$1
toolchain=$2
for unit in keybindings settings cli/preferences; do
    mkdir -p "$scratch/$unit"
    for path in crates/codedive-"$unit"/src/*.rt; do
        sed -e '/^#!\[dialect(Rust)\]$/d' -e '/^#!\[targets("x86_64-linux")\]$/d' \
            -e '/^#!*\[total\]$/d' -e '/^    ensures [a-z_]* *{ .* }$/d' -e '/^    spec { .* }$/d' \
            "$path" > "$scratch/$unit/$(basename "$path" .rt).rs"
    done
done
sed -e '/^#\[total\]$/d' -e '/^    ensures { .* }$/d' \
    crates/codedive-settings/policy/src/lib.rt > "$scratch/settings/policy.rs"
build_control() {
    local name=$1 root=$2
    shift 2
    local flags=(--edition 2024 --crate-name "$name" -D warnings "$scratch/$root.rs" -L "dependency=$scratch")
    for dep in "$@"; do flags+=(--extern "$dep=$scratch/lib$dep.rlib"); done
    rustc "+$toolchain" "${flags[@]}" --crate-type lib -o "$scratch/lib$name.rlib"
    if [[ "$name" == codedive_cli_preferences ]]; then
        rustc "+$toolchain" "${flags[@]}" --test -o "$scratch/test-$name"
        "$scratch/test-$name" --nocapture
    fi
}
build_control keybindings_policy keybindings/policy
build_control codedive_keybindings keybindings/lib keybindings_policy codedive_json
build_control codedive_settings_policy settings/policy
build_control codedive_settings_core settings/data codedive_settings_policy codedive_json
build_control codedive_settings settings/lib codedive_settings_policy codedive_settings_core codedive_json
build_control codedive_cli_preferences cli/preferences/lib codedive_keybindings codedive_settings_core codedive_json codedive_tui
