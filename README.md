# Codedive

Codedive is a coding agent client written in Rattle. The development build runs one foreground chat turn with an OpenAI-compatible HTTP server. It reads a prompt, piped text and files you select. The answer goes to standard output. Diagnostics go to standard error.

## Try a local model

Start a trusted chat completions server on your machine. Replace `example-model` with its model ID and change the port as needed. The CLI appends `/chat/completions` to the API root.

```sh
codedive --version
codedive --offline --base-url http://127.0.0.1:8080/v1 --model example-model \
  -p 'Explain the public interface in two sentences.' @SPEC.md

printf '%s\n' 'a = 6 * 7' | codedive --offline \
  --base-url http://127.0.0.1:8080/v1 --model example-model
```

`--offline` allows only loopback connections from the client. A server running on loopback can have its own network access. This build uses unencrypted HTTP. Keep credentials and private material off untrusted networks. The command sends the selected input to the server. It does not execute tool calls, retry a failed turn or write a session.

### Choose a provider

For repeated use, create a private `~/.codedive` directory and put these two files there. Both files support comments and trailing commas.

**settings.json**

```json
{
  "defaultProvider": "local",
  "defaultModel": "example-model"
}
```

**models.json**

```json
{
  "providers": {
    "local": {
      "api": "openai-completions",
      "baseUrl": "http://127.0.0.1:8080/v1"
    }
  }
}
```

`CODEDIVE_HOME` selects a different absolute configuration directory. For compatibility, the CLI also recognizes `PRIME_AGENT_CODING_AGENT_DIR` and falls back to `~/.prime/agent` when the Codedive directory is absent. The first explicit directory wins. Use a dedicated configuration for Codedive to keep provider choices separate.

```sh
codedive --offline --provider local --thinking high \
  --system-prompt 'Answer briefly.' -p 'What are the build dependencies?' @MODULE.bazel
```

* For a trusted local server that requires authentication, inject a credential into the process and pass `--api-key-env NAME`. A literal `--api-key` may appear in shell history or process listings. The optional profile field `apiKey` names an environment variable. Without such a variable, the value itself is the key. Shell commands in this field are unsupported. An explicit `--base-url` never inherits a profile's key.
* Input order is piped text, file contents and prompt words. The client trims piped text and stops waiting when a pipe stays silent for 250 ms. For slower commands, set `PI_STDIN_TIMEOUT_MS` to at most 30000. Type `@@name` for a literal `@name`. Piped text cannot select a file. Regular files with PNG, JPEG, GIF or WebP signatures become image blocks. Other files are decoded as UTF-8 with replacement for invalid sequences.
* A zero stdin timeout skips piped input. An explicit `@file` follows symbolic links to regular files. The server receives the absolute attachment name. Check the target and path before sharing a file.
* Use literal `test`, `dummy` or `unused` only as placeholder profile keys. These words stay visible in prompts and answers. Credentials read from the environment stay protected regardless of length.
* A request and a response each have a 64 MiB limit. Response headers have a 32 KiB limit. The client waits up to five minutes of socket inactivity. It buffers streamed text until completion. A token-limited answer includes a warning. Filtered answers and provider failures exit nonzero without printing partial text. Use the exit status when piping the result to another command.

## Build and test

Use Linux x86-64 with AVX2, GCC, Git and Bazelisk installed as `bazel`. Prepare the [pinned Rattle checkout](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle) following its bootstrap instructions. Set `RATTLE_ROOT` to the repository root containing the `rattle/` directory. The repository helper checks this revision against [MODULE.bazel](MODULE.bazel).

```sh
export RATTLE_ROOT=/path/to/rattle
harness=workspace/harness-tooling/repo-harness-cli
"$harness" verify-rattle
"$harness" bazel build -c opt //:codedive
"$harness" bazel test //crates/...
bin="$PWD/bazel-bin/crates/codedive-cli/codedive"
"$bin" --help
```

Bun 1.3.14 runs the external, loopback-only integration tests. They use synthetic replies and require no account. Add `--extended` to each probe to include delayed responses and long streams.

```sh
bun crates/codedive-cli/probe/print.ts "$bin"
bun crates/codedive-cli/probe/print-wire.ts "$bin"
```

To install, copy the built executable to an unused destination on your path. Replace only an installation you own. Remove that copy to uninstall. Keep or back up your configuration separately.

The external CI job checks the Rust dialect with a pinned `rustc` and runs unit tests and local probes. The product build uses Rattle. See [SPEC.md](SPEC.md) for the roadmap and [LICENSE](LICENSE) for the license.
