#!/usr/bin/env bash
# External syntax and unit checks for the Rust dialect. Product builds use Rattle.
set -euo pipefail
umask 077
unset CDPATH
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
toolchain=nightly-2025-09-03

# Build and test the executable subset. Stage 5 checks the original contracts.
cli_core() {
    local core=$1 lib=codedive_cli_$1 path dep
    shift
    mkdir "$scratch/$core"
    for path in "crates/codedive-cli/$core/src/"*.rt; do
        sed -e '1{/^#!\[dialect(Rust)\]$/d;}' -e '/^#\[total\]$/d' \
            -e '/^    ensures [a-z][a-z]* { .* }$/d' "$path" > "$scratch/$core/$(basename "$path" .rt).rs"
    done
    local flags=(--edition 2024 --crate-name "$lib" -D warnings -L "dependency=$scratch" "$scratch/$core/lib.rs")
    for dep in "$@"; do
        flags+=(--extern "codedive_$dep=$scratch/libcodedive_$dep.rlib")
    done
    rustc "+$toolchain" "${flags[@]}" --crate-type lib -o "$scratch/lib$lib.rlib"
    rustc "+$toolchain" "${flags[@]}" --test -o "$scratch/test-$lib"
    "$scratch/test-$lib" --nocapture
    args+=(--extern "$lib=$scratch/lib$lib.rlib")
}

bash crates/codedive-sys/probe/dialect.sh "$scratch" "$toolchain"
rustc "+$toolchain" --version
# Compile the executable part of the subcommand graph. Bazel checks the contracts.
command_library() {
    local name=$1 dir=crates/codedive-$2 root=$3 file dep
    shift 3
    mkdir -p "$scratch/$name"
    while IFS= read -r -d '' file; do
        file=${file#"$dir/src/"}
        mkdir -p "$scratch/$name/$(dirname "$file")"
        sed -E '/^#!\[(dialect|targets)\(/d; /^#!?\[total\]$/d; /^ *(requires|ensures|decreases|spec) .*\}$/d' \
            "$dir/src/$file" > "$scratch/$name/${file%.rt}.rs"
    done < <(find "$dir/src" -name '*.rt' -type f -print0)
    local flags=(--edition 2024 --crate-name "$name" -D warnings -L "dependency=$scratch" "$scratch/$name/$root.rs")
    for dep in "$@"; do flags+=(--extern "$dep=$scratch/lib$dep.rlib"); done
    rustc "+$toolchain" "${flags[@]}" --crate-type lib -o "$scratch/lib$name.rlib"
    if [[ $name == codedive_cli_subcommands ]]; then
        rustc "+$toolchain" "${flags[@]}" --test -o "$scratch/test-$name"
        "$scratch/test-$name" --nocapture
    fi
}

for unit in json subagents jobs message retry session compact edit tui files http tls \
            anthropic responses google-mistral bedrock providers prompt skills cli; do
    src=crates/codedive-$unit/src
    mkdir -p "$scratch/$unit"
    root=lib
    if [[ $unit == cli ]]; then root=main; fi
    grep -Fxq '#![dialect(Rust)]' "$src/$root.rt"
    while IFS= read -r -d '' path; do
        module=${path#"$src"/}
        mkdir -p "$scratch/$unit/$(dirname "$module")"
        filter=('1{/^#!\[dialect(Rust)\]$/d;}')
        if [[ $unit/$module == subagents/lib.rt || $unit/$module == subagents/policy.rt || $unit == skills ]]; then
            filter+=(-e '/^#!\[targets("x86_64-linux")\]$/d' -e '/^#!\[total\]$/d'
                     -e '/^ *ensures [a-z_]* { .* }$/d')
        fi
        if [[ $unit/$module == jobs/lib.rt || $unit == prompt ]]; then
            # The external control runs the same code without AnTT annotations.
            filter+=(-e '/^#!\[targets("x86_64-linux")\]$/d' -e '/^#\[total\]$/d'
                     -e '/^ *ensures [a-z]* { .* }$/d')
        fi
        if [[ $unit/$module == edit/disk.rt || $unit/$module == retry/single.rt ||
              $unit/$module == session/receipt.rt || $unit/$module == responses/subset.rt ||
              $unit/$module == responses/stream.rt || $unit/$module == providers/metering.rt ]]; then
            # The external Rust control cannot check Rattle postconditions.
            # Bazel still verifies the original proved library.
            filter+=(-e '/^#\[total\]$/d' -e '/^ *ensures [a-z][a-z]* { .* }$/d')
        elif [[ $unit/$module == compact/session.rt || $unit/$module == json/lib.rt ]]; then
            filter+=(-e '/^ *#\[total\]$/d' -e '/^ *ensures { .* }$/d')
        elif [[ $unit == http ]]; then
            filter+=(-e '/^ *#\[total\]$/d' -e '/^ *#\[never_panics\]$/d'
                     -e '/^ *requires { .* }$/d' -e '/^ *ensures [a-z][a-z]* { .* }$/d')
        fi
        sed -e "${filter[@]}" "$path" > "$scratch/$unit/${module%.rt}.rs"
    done < <(find "$src" -type f -name '*.rt' -print0)
    if [[ $unit == cli && $(uname -s) == Darwin ]]; then
        # Only the external macOS control needs the Darwin open(2) flag.
        sed -i '' -e 's/NONBLOCK: i32 = 0o4000;/NONBLOCK: i32 = 0x04;/' "$scratch/cli/input.rs"
        sed -i '' -e 's/0o404000/0x104/g' "$scratch/cli/host.rs"
    fi
    name=codedive_${unit//-/_}
    args=(--edition 2024 --crate-name "$name" -D warnings "$scratch/$unit/$root.rs")
    if [[ $unit == session || $unit == tui || $unit == providers || $unit == skills ]]; then
        policy=${unit}_policy
        policy_src=crates/codedive-$unit/policy/src/lib.rt
        case $unit in
            providers) policy_src=$src/policy.rt ;;
            skills) policy=skill_policy policy_src=$src/policy.rt ;;
        esac
        # Typecheck the executable subset here. Stage-5 consumes the original
        # contracts and proves the policy and its tests separately.
        sed -e '/^#!*\[dialect(Rust)\]$/d' -e '/^#!*\[targets("x86_64-linux")\]$/d' -e '/^#!*\[total\]$/d' \
            -e '/^    ensures [a-z_]* { .* }$/d' -e '/^    spec { .* }$/d' "$policy_src" > "$scratch/$policy.rs"
        policy_args=(--edition 2024 --crate-name "$policy" -D warnings "$scratch/$policy.rs")
        rustc "+$toolchain" "${policy_args[@]}" --crate-type lib -o "$scratch/lib$policy.rlib"
        rustc "+$toolchain" "${policy_args[@]}" --test -o "$scratch/test-$policy"
        "$scratch/test-$policy" --nocapture
        args+=(--extern "$policy=$scratch/lib$policy.rlib")
    fi
    case $unit in
        json|tui|files|http|tls) ;;
        *) args+=(--extern "codedive_json=$scratch/libcodedive_json.rlib") ;;
    esac
    if [[ $unit == tls ]]; then
        sed -e '/^#\[total\]$/d' -e '/^    ensures { .* }$/d' \
            crates/codedive-tls/policy/src/lib.rt > "$scratch/tls_policy.rs"
        policy_args=(--edition 2024 --crate-name codedive_tls_policy -D warnings "$scratch/tls_policy.rs")
        rustc "+$toolchain" "${policy_args[@]}" --crate-type lib -o "$scratch/libcodedive_tls_policy.rlib"
        rustc "+$toolchain" "${policy_args[@]}" --test -o "$scratch/test-tls-policy"
        "$scratch/test-tls-policy" --nocapture
        args+=(--extern "codedive_tls_policy=$scratch/libcodedive_tls_policy.rlib")
    fi
    if [[ $unit == subagents ]]; then
        rustc "+$toolchain" --edition 2024 --crate-name subagents_policy -D warnings \
            --crate-type lib "$scratch/subagents/policy.rs" -o "$scratch/libsubagents_policy.rlib"
        args+=(--extern "subagents_policy=$scratch/libsubagents_policy.rlib")
    fi
    case $unit in
        session|compact|retry|anthropic|responses|google-mistral|bedrock|providers|prompt|cli)
            args+=(--extern "codedive_message=$scratch/libcodedive_message.rlib") ;;
    esac
    if [[ $unit == providers ]]; then
        for dep in anthropic bedrock google_mistral http responses; do
            args+=(--extern "codedive_$dep=$scratch/libcodedive_$dep.rlib")
        done
    fi
    if [[ $unit == skills ]]; then
        bash tools/ci/preferences-dialect.sh "$scratch" "$toolchain"
        args+=(--extern "codedive_http=$scratch/libcodedive_http.rlib"
               --extern "codedive_settings_core=$scratch/libcodedive_settings_core.rlib" -L "dependency=$scratch")
    fi
    if [[ $unit == cli ]]; then
        for unit_name in rpc acp factory factory-runner fork update; do
            command_library "${unit_name//-/_}_policy" "$unit_name" policy
        done
        command_library log_policy logs policy
        command_library package_policy packages policy
        command_library codedive_images_policy images/policy lib
        command_library rpc_wire rpc wire codedive_json codedive_message
        command_library codedive_rpc rpc lib rpc_policy rpc_wire codedive_json codedive_message
        command_library codedive_acp acp lib acp_policy codedive_json
        command_library codedive_a2a a2a lib codedive_json
        command_library codedive_export export lib codedive_json codedive_message
        command_library codedive_factory factory lib factory_policy codedive_json
        command_library codedive_factory_runner factory-runner lib factory_runner_policy codedive_json
        command_library codedive_factory_page factory-page lib codedive_tui
        command_library codedive_fork fork lib fork_policy codedive_json codedive_message codedive_session
        command_library codedive_images images lib codedive_images_policy codedive_json codedive_message
        command_library codedive_logs logs lib log_policy codedive_json
        command_library codedive_packages packages lib package_policy codedive_json
        command_library codedive_update update lib update_policy
        cli_core state_core json session tui
        command_library codedive_cli_subcommands cli/subcommands lib codedive_cli_state_core codedive_a2a codedive_acp codedive_export \
            codedive_factory codedive_factory_page codedive_factory_runner codedive_fork codedive_images codedive_json \
            codedive_logs codedive_message codedive_packages codedive_rpc codedive_session codedive_tui codedive_update
        args+=(--extern "codedive_cli_subcommands=$scratch/libcodedive_cli_subcommands.rlib"
               --extern "codedive_compact=$scratch/libcodedive_compact.rlib"
               --extern "codedive_edit=$scratch/libcodedive_edit.rlib"
               --extern "codedive_files=$scratch/libcodedive_files.rlib"
               --extern "codedive_http=$scratch/libcodedive_http.rlib"
               --extern "codedive_subagents=$scratch/libcodedive_subagents.rlib"
               --extern "codedive_jobs=$scratch/libcodedive_jobs.rlib"
               --extern "codedive_prompt=$scratch/libcodedive_prompt.rlib"
               --extern "codedive_providers=$scratch/libcodedive_providers.rlib"
               --extern "codedive_retry=$scratch/libcodedive_retry.rlib"
               --extern "codedive_skills=$scratch/libcodedive_skills.rlib"
               --extern "codedive_tui=$scratch/libcodedive_tui.rlib"
               --extern "codedive_session=$scratch/libcodedive_session.rlib"
               --extern "codedive_sys=$scratch/libcodedive_sys.rlib"
               --extern "codedive_tls=$scratch/libcodedive_tls.rlib" -L "dependency=$scratch")
        cli_core core json
        cli_core render_core compact json message session tui
        cli_core session_core compact files http json message session tui
        cli_core ui_core tui
    fi
    if [[ $unit == cli ]]; then
        args+=(--extern "codedive_settings=$scratch/libcodedive_settings.rlib"
               --extern "codedive_cli_preferences=$scratch/libcodedive_cli_preferences.rlib")
        if [[ $(uname -sm) == "Linux x86_64" ]]; then
            rustc "+$toolchain" "${args[@]}" -o "$scratch/print-control"
        else
            rustc "+$toolchain" "${args[@]}" --emit metadata -o "$scratch/print-control.rmeta"
        fi
    else
        rustc "+$toolchain" "${args[@]}" --crate-type lib -o "$scratch/lib$name.rlib"
        # Bazel runs the TLS handshake tests with codedive_http and OpenSSL.
        if [[ $unit == tls ]]; then continue; fi
    fi
    rustc "+$toolchain" "${args[@]}" --test -o "$scratch/test-$unit"
    if [[ $unit == session && $(uname -s) == Darwin ]]; then
        echo 'Linux only: live tool-journal recovery requires the writer birth time from /proc/self/stat'
        "$scratch/test-$unit" --nocapture --skip tests::tool_appends_retry_and_reopen_preserve_confirmed_results \
            --skip metadata::tests::marker_retry_keeps_one_identity_and_never_enters_main_context \
            --skip queue::tests::a_prepared_notice_cannot_be_promoted_twice
    else
        "$scratch/test-$unit" --nocapture
    fi
done
if [[ $(uname -sm) != "Linux x86_64" ]]; then
    echo "Executable CLI controls require Linux x86-64."
    exit 0
fi
bun crates/codedive-cli/probe/print.ts "$scratch/print-control"
bun crates/codedive-cli/probe/print-wire.ts "$scratch/print-control"
bun crates/codedive-cli/probe/compat.ts "$scratch/print-control"
if [[ $(uname -s) == Linux ]]; then
    bun crates/codedive-cli/probe/session.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/lease.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/recovery.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/durability.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/retry.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/retry-guard.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/retry-usage.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/context.ts "$scratch/print-control" --extended
    bun crates/codedive-cli/probe/events.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/turn.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/queue.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/coexist.ts "$scratch/print-control"
    for source in home state local compat fallback; do
        bun crates/codedive-cli/probe/profile.ts "$scratch/print-control" "$source"
    done
    bun crates/codedive-cli/probe/early.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/https.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/formats.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/system.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/terminal-options.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/typing.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/guard.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/scroll.ts "$scratch/print-control" --extended
    bun tests/cell/cell.ts "$scratch/print-control"
    bun tests/cell/turn-loop.ts "$scratch/print-control"
    bun tests/cell/replay.ts "$scratch/print-control"
    bun tests/cell/live-tools.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/waiting.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/steer.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/steer-screen.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/saved-screen.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/stop-shell.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/shell.ts "$scratch/print-control"
    bun crates/codedive-cli/probe/shell-owner.ts "$scratch/print-control"
fi
