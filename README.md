# Codedive

Codedive is a coding agent client written in Rattle. Run a single foreground chat turn or keep a local chat open for multiple clients. Both modes use a model provider over HTTPS or HTTP, in one of nine [request formats](#choose-a-provider). Print mode reads a prompt, piped text and files you select. The answer goes to standard output. Diagnostics go to standard error.

## Check an installation offline

Use an empty private directory on Linux. The first command asks the built-in
`echo` tool to return the input and records the result. The second command
checks the saved events and returns the same JSON result and SHA-256 digest.

```sh
state="$(mktemp -d)"
codedive run --state-dir "$state" --task init03-smoke --input hello
codedive resume --state-dir "$state" --task init03-smoke --verify
```

This check runs without a model, network or daemon. The directory holds one
`init03-smoke.jsonl`. Use a new directory for a different input. See the
[offline task contract](SPEC.md#first-public-interface) for recovery limits.

To check a saved chat, pass its ID as the task and your state directory, which
is `~/.codedive` by default. Run the command in the chat's project directory.

```sh
codedive resume --state-dir ~/.codedive --task ID --verify
```

The command prints the last answer and its digest. It uses no model or tool and
writes nothing, so the chat can stay open. It fails if a record is damaged, if a
resume could not read a record or one of its fields, or if the last turn has no
finished answer.

## Try a local model

Start a trusted chat completions server on your machine. Replace `example-model` with its model ID and change the port as needed. The CLI appends `/chat/completions` to the API root.

```sh
codedive --version
codedive --offline --base-url http://127.0.0.1:8080/v1 --model example-model \
  -p 'Explain the public interface in two sentences.' @SPEC.md

printf '%s\n' 'a = 6 * 7' | codedive --offline \
  --base-url http://127.0.0.1:8080/v1 --model example-model
```

`--offline` allows only loopback connections from the client. A server running on loopback can have its own network access. An `http://` connection is not encrypted. Keep credentials and private material off untrusted networks. The command sends your input to the server. The server can request visible files in the project directory. Use a trusted server and check the [tool permissions](#tool-permissions) before sharing a project.

An `https://` server needs a certificate that matches its host name and that this system trusts. `NODE_EXTRA_CA_CERTS` can name a PEM file with a private CA. The first HTTPS request loads OpenSSL 3 (`libssl.so.3`) from the system. TLS 1.2 and 1.3 are accepted and a refused certificate never leads to an unencrypted retry.

`HTTPS_PROXY` and `HTTP_PROXY` name the proxy for each kind of address and `ALL_PROXY` covers both. `NO_PROXY` lists hosts, addresses and networks that connect directly. Lowercase names work too. Write a proxy as `http://HOST:PORT` or `http://USER:PASSWORD@HOST:PORT`. An `https://` request goes through a tunnel, so the proxy learns only the name of the server. Loopback addresses and `--offline` never use a proxy. If a proxy fails or has another form, such as `socks5://`, the request ends with an error and never connects directly. A running manager keeps the variables it was started with. After a change, end it and its live chats with `codedive shutdown --force`.

### Chat in a terminal

With a local model listening on port 8080, open a terminal and run

```sh
codedive ui --local 8080 --model example-model
```

With the provider files below, run `codedive` on its own. Start typing as soon as `opening>` appears. The prompt changes to `ready>` once the session is attached. The first Enter waits for that connection.

The first start asks whether the model may run Python and shell commands, edit files and start subagents. Enter refuses. Codedive saves your answer as [tool permissions](#tool-permissions) and asks again only after you remove `tools` and `cell` from `~/.codedive/settings.json`. If you answer in another terminal first or change these settings while the question is open, the later answer is not saved and that terminal returns to your shell.

While an answer streams, you can type the next draft or scroll through the loaded conversation. Headings, list items and fenced code have a simple text layout. The screen labels provider reasoning, tool requests and their results. A failed or interrupted turn shows an incomplete notice. A token limit has a separate warning.

After a response with usage data, the top line shows the latest token count and, when available, the model's context window. Open a saved conversation with `codedive ui --resume ID`, `codedive ui --resume PATH` or `codedive ui --continue`. The first screen reads the saved branch directly. When the connection opens, it replaces the current turn with the live version so you can follow an answer in progress.

| Key | Effect |
| --- | --- |
| Enter | Submit a draft. During an answer, steer the next turn. |
| Alt+Enter | Queue a follow-up behind steering. |
| Alt+Up or Alt+Down | Browse waiting prompts without losing your draft. |
| Ctrl+Alt+Up or Ctrl+Alt+Down | Move the selected prompt one place within its queue. |
| Shift+Enter or explicit Kitty Ctrl+J | Insert a line break in terminals that send distinct key codes. |
| Escape | Leave a queue edit, or stop the current answer and run waiting prompts. |
| Ctrl+C | Cancel an active answer, keep unsent text or exit an idle chat with an empty draft. |
| Ctrl+Z and then `fg` | Suspend the foreground job and restore its screen. Use Ctrl+_ for undo. |
| Ctrl+D on an empty draft | Leave the chat running in the background. |
| Page Up or Page Down | Move through loaded rows. Return to the bottom to follow new output. |
| Left at the start of the draft | Open the session list. Escape returns to the previous view. |

While editing a queued prompt, Enter saves it as steering and Alt+Enter saves it as a follow-up. Submit a blank edit to remove the prompt. An empty draft outside queue editing sends nothing. If another screen changes or delivers your selection, a rejected edit stays available until you dismiss it.

Set `steeringMode` or `followUpMode` in `settings.json` to `all` or `one-at-a-time`. By default, steering sends all waiting steering prompts as separate messages in one request. A follow-up waits for its own answer. Steering can redirect the next request after a group of tools completes. It leaves an active request alone until then. Esc closes the active stream, preserves the visible partial answer for the next turn and interrupts a command being awaited. A previously detached job can keep running.

When a manager already exists, its launch settings stay in effect. The terminal checks explicit provider, model, base URL, thinking, system prompt and offline constraints before sending any input. If the manager or worker conflicts with your selection, the draft stays offline. Use a separate private state directory and socket for a different configuration. You can also stop the old manager after checking its active sessions.

Use `codedive list --json` to find the `activeSessionId` of a running chat. In a second terminal with the same state directory, run `codedive attach ID`. For an imported ID that looks like an option, put `--` immediately before the ID. For example, `codedive attach -- --route` joins the session named `--route`. The new display shows the saved conversation and the answer so far, even while the provider is silent. The chat keeps its original project directory. Check which chat you selected before sending commands.

Each display has its own input draft. Both see submitted prompts, queued work and tool results. Either can stop the current answer with Escape. Ctrl+D with an empty draft detaches only that display. To join a stopped chat, run `codedive ui --resume ID` from its original project directory. `attach` accepts a live ID only. It never opens a file path or creates a new session.

If a session process crashes, the screen keeps your draft while the manager reopens that chat. Waiting prompts can run on their own. The unfinished turn is marked **interrupted**. When the screen offers **Ctrl+R**, press it once to submit that prompt as a new turn. It leaves your draft untouched. Check the saved conversation first, especially if another client sent a retry. For a group of prompts or an interrupted tool call, check the actual effects before giving further instructions. Recovery cannot undo an external action.

A refused prompt stays editable. If the session has not acknowledged a submission within four seconds, the screen disconnects. Check the transcript before sending that prompt again. On a terminal with bracketed paste, a multiline paste enters the draft as a single edit.

Use `--sync` on terminals that support synchronized output. The optional `--catalog` records use of a fresh public catalog snapshot in the private state directory. The context size comes from the selected model's row. Local undated catalogs can supply a size without a benchmark receipt.

### Find and resume a chat

Press Left at the start of your draft, or use `/resume`, `/list` or `/switch`. To start directly in the picker, run `codedive --resume` in a terminal.

1. Type part of a title or project folder. A query with a slash searches the project path. Titles rank first, then folders, then session IDs.
2. Move with Up and Down. Enter joins a live chat or previews a saved transcript. Escape returns to your draft. Browsing leaves a running answer alone.
3. In a saved preview, check the project shown above `resume>`. The first submission resumes the chat **in that project**, even if you opened the picker from another directory. If the file or project changed, select it again. Viewing a saved chat alone starts no worker and sends no request.

Use `codedive agents`, `codedive list`, `codedive sessions` or a piped `codedive --resume` for the same text inventory. `codedive sessions --json` includes paths and worker status. These listings can include conversation titles or the beginning of a prompt. Treat their output as private. The separate `codedive list --json` management command reports only live workers and may start a missing manager.

The picker rescans while open. It reuses unchanged titles in memory and writes no index. It skips unreadable files and invalid headers, and reports a filename for inspection. Verify damaged histories before resuming. A nonresponsive worker may briefly appear as saved. The session lease still applies.

### Complete a file name

Type `@` at the beginning of a word or after `=`. Type part of a path and
choose a row with Up or Down. Enter or Tab inserts the selected path. A
directory keeps the menu open. Escape closes it and leaves the draft intact.
If the menu has no selected row, Enter submits the draft.

The menu searches the selected chat's project. A saved preview opened from
a different directory still uses its own project. The search runs in the
background and marks incomplete results as partial. It follows non-cyclic
links. Explicit directory prefixes such as `@../`, `@~/` or an ignored
directory can show names beyond the default index. The terminal screen
receives only the absolute `HOME` and `XDG_CONFIG_HOME` paths for home
lookups and Git excludes.

In a chat, completion adds path text to the draft. It attaches no bytes and
grants no tool permission. Inspect a path before passing it as a startup
`@file` argument, which reads the file. In a shell line the command itself
determines what it reads.

### Use commands in the terminal

Type `/` for the menu. Filter by name or alias, move with the arrow keys, then use Tab to complete or Enter to run the selected command. Press Esc to leave a panel. Use Page Up and Page Down to read long results.

| Input | What happens |
| --- | --- |
| `/new` or `/clear` | Leave the current worker running and open a fresh chat. `/clear` takes no arguments. |
| `/new --name "Build notes" -- Summarize this project` | Save the new name before sending the first prompt. A failed rename leaves the prompt in the editor. |
| `/name Build notes` or `/rename Build notes` | Rename this idle session. |
| `/session` | Read the active session ID, file, name and message counts. |
| `/context` or `/usage` | Read token totals from the current branch. Missing usage and unpriced costs are marked. `/context all` currently shows the same single session. |
| `/system-prompt` | View the system text used by this worker. |
| `/compact [focus]` | Summarize older messages and keep the recent conversation. |
| `/btw What changed?` or `/side What changed?` | Ask a separate question while the main turn continues. Esc dismisses the answer panel. |
| `/btw --cancel` | Stop the current side request and keep earlier exchanges. |
| `/btw --close` | Stop and forget the side conversation for this display. |
| `/copy` | Ask the terminal to copy the last assistant reply via OSC 52, up to 512 KiB. Your terminal may decline the request. |
| `/hotkeys`, `/help`, `/changelog` | Show keyboard shortcuts, basic commands or release notes. |
| `/quit` or `/exit` | Detach this display. |

Codedive recognizes 41 built-in command names and five aliases from Prime Agent. Other recognized features show an availability notice. A near miss such as `/modle` suggests `/model` locally. An unrelated slash-prefixed message such as `/zzzz hello` goes to the model like ordinary text.

A side question goes to the selected provider with a snapshot of the saved conversation and the side answers on this connection. The unfinished portion of a live answer stays outside that snapshot. Tools are disabled. The side conversation stays out of the main transcript, other displays and future main requests. Disconnecting discards it. The provider can still record and charge for each request.

Each connection can have one side question running, up to two across the session. A side thread holds up to 32 answered questions, 64 KiB per question or answer, and 512 KiB of text overall. When the model asks for tools, the client replies with a refusal and allows at most three requests for the question, subject to the configured request limit. `/context` shows reported side tokens and requests without usage separately for the current worker. Once the main turn settles, the journal stores aggregate side usage without question or answer text. Saved summary and side tokens are separate from the main token count. Usage still pending when a worker crashes can be lost.

When [shell access](docs/shell.md) is enabled, an unread ordinary background job can [start a follow-up turn](docs/shell.md#background-completion-messages) even with the display disconnected. Set `agentInbox.enabled` to `false` to disable these requests. Use a [persistent script](docs/shell.md#persistent-scripts) for a job that should survive shutdown without follow-ups.

With [shell access](docs/shell.md) explicitly enabled, enter `!pwd` to run a command. Its output is saved in the conversation and becomes part of later model input. Use `!!pwd` to exclude that command and its output from model context. Both forms are visible to other displays and saved locally. Keep secrets out of commands. Esc stops the running process group. Detaching leaves it running.

### Summarize a long session

Run `/compact` in an idle saved chat. Add a focus such as `/compact preserve the build errors and pending checks`. Codedive sends older turns to the current provider with tools disabled. Press Esc to cancel a running summary, including the first one after reopening a saved chat. Codedive appends the summary to the journal only after a successful response. The next model request uses the summary and the retained turns. The terminal and saved file still contain the original messages. A summary can omit details. Inspect the notice and keep critical instructions in the recent turns.

Automatic compaction uses the selected model's `contextWindow` and `maxTokens` from the provider file. `maxTokens` also limits each answer. A listed model without them has a window of 128,000 and a limit of 16,384 tokens. For a model that is not listed both are unknown, so the threshold check is skipped and no limit is sent. To change the defaults, add this section to the private session settings.

```json
{
  "compaction": {
    "enabled": true,
    "thresholdPercent": 95,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

Codedive estimates the next turn from the latest provider counts and newer messages. The planner also reserves answer space. The threshold can fall below the requested percentage. If the prompt and tools leave too little room for a summary, shorten the prompt or use a larger window.

An HTTP 413 or an HTTP 400 with a context-length diagnostic can trigger one recovery attempt per turn. A failed summary leaves the last successful checkpoint in use. A summary that reaches its output limit can be requested once more at a shorter length. Summary requests and the retry count toward `tools.maxRequests`. Setting `enabled` to `false` disables automatic summary requests and overflow recovery. Manual `/compact` still works. Wait for a saved outcome after a storage warning. A pending sync retries the same bytes.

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

The `api` value of a provider, or of one of its models, selects the request format. Without it the CLI uses chat completions. A model's own `baseUrl` replaces that of its provider.

| `api` | `baseUrl` | Credential |
| --- | --- | --- |
| `openai-completions` | API root. The CLI appends `/chat/completions` | `apiKey`, optional |
| `anthropic-messages` | `https://api.anthropic.com` | `apiKey` with an API key. The token of a personal Claude plan is refused |
| `openai-responses` | `https://api.openai.com/v1` | `apiKey` |
| `azure-openai-responses` | `https://NAME.openai.azure.com` | `apiKey` |
| `openai-codex-responses` | `https://chatgpt.com/backend-api` | `apiKey` with a ChatGPT access token |
| `google-generative-ai` | `https://generativelanguage.googleapis.com/v1beta` | `apiKey` |
| `google-vertex` | `https://{location}-aiplatform.googleapis.com` | `GOOGLE_CLOUD_API_KEY` or `GOOGLE_OAUTH_ACCESS_TOKEN` |
| `mistral-conversations` | `https://api.mistral.ai` | `apiKey` |
| `bedrock-converse-stream` | `https://bedrock-runtime.us-east-1.amazonaws.com` | `AWS_BEARER_TOKEN_BEDROCK`, or `AWS_ACCESS_KEY_ID` with `AWS_SECRET_ACCESS_KEY` and optionally `AWS_SESSION_TOKEN` |

Azure also reads `AZURE_OPENAI_API_VERSION` and `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` (`model=deployment,…`), Vertex reads `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`, and Bedrock reads `AWS_REGION`. Files with AWS profiles or Google service accounts are not read yet. A thinking level is sent only to a model with `"reasoning": true` or a level in its `thinkingLevelMap`, as the nearest level it has. The level you ask for with `--thinking` or `/effort` stays with the chat when you change the model. Without one the saved default counts, else `medium`. For a model that `models.json` does not describe, Codedive trusts that it has the level you ask for. Some servers take no levels, or only on and off. Each answer is saved with the provider's signatures, so the next request and a resumed chat can return them.

A chat completions request has the fields that the named provider or the address in `baseUrl` is known to take. An unknown server is treated like OpenAI. If yours refuses a field, correct it in `compat` of the provider or of one model, for example `"compat": { "supportsStore": false, "maxTokensField": "max_tokens" }`. The model's entry wins, and a `null` there cancels what the provider's entry says. `supportsUsageInStreaming`, `supportsDeveloperRole` and `supportsReasoningEffort` can be switched off in the same way, and `thinkingFormat` is `openai`, `openrouter`, `deepseek`, `zai`, `qwen` or `qwen-chat-template`.

`CODEDIVE_HOME` selects a different absolute directory for configuration and sessions. `CODEDIVE_STATE_DIR` is a compatibility alias used when `CODEDIVE_HOME` is unset. Without either setting the CLI also recognizes `PRIME_AGENT_CODING_AGENT_DIR` for provider configuration and falls back to `~/.prime/agent` if the default Codedive directory has no provider files. Use a dedicated configuration for Codedive to keep provider choices separate.

```sh
codedive --offline --provider local --thinking high \
  --system-prompt 'Answer briefly.' -p 'What are the build dependencies?' @MODULE.bazel
```

* For a trusted local server that requires authentication, inject a credential into the process and pass `--api-key-env NAME`. A literal `--api-key` may appear in shell history or process listings. The optional profile field `apiKey` names an environment variable. Without such a variable, the value itself is the key. Shell commands in this field are unsupported. An explicit `--base-url` never inherits a profile's key.
* Input order is piped text, file contents and prompt words. The client trims piped text and stops waiting when a pipe stays silent for 250 ms. For slower commands, set `PI_STDIN_TIMEOUT_MS` to at most 30000. Type `@@name` for a literal `@name`. Piped text cannot select a file. Regular files with PNG, JPEG, GIF or WebP signatures become image blocks. Other files are decoded as UTF-8 with replacement for invalid sequences.
* A zero stdin timeout skips piped input. An explicit `@file` follows symbolic links to regular files. The server receives the absolute attachment name. Check the target and path before sharing a file.
* Use literal `test`, `dummy` or `unused` only as placeholder profile keys. These words stay visible in prompts and answers. Credentials read from the environment stay protected regardless of length.
* A request and a response each have a 64 MiB limit. Response headers have a 32 KiB limit. The client waits up to five minutes of socket inactivity. It buffers streamed text until completion. A token-limited answer includes a warning. Filtered answers and provider failures exit nonzero without printing partial text. Use the exit status when piping the result to another command.

### Give the model project rules and skills

Codedive writes one system message when a session starts and keeps it until the session ends. It names the tools the model can call, then adds the `AGENTS.md` files of your own folder and of every folder from the filesystem root to the project. A folder without `AGENTS.md` can have a `CLAUDE.md`. Your own folder is `~/.codedive`, or `CODEDIVE_HOME`, once it holds rules, `skills` or `prompts`. Until then it is the folder of your provider settings. With Python enabled the message also explains the Python functions of this session. Skills appear when the model has Python or a shell, because it opens their files itself.

| To do this | Use |
| --- | --- |
| See the message that a new chat would send | `codedive prompt`, or `/system-prompt` inside a chat |
| See which skills are active, and why one is not | `codedive skills` |
| Give the model a skill | `/skill:NAME your request`, in a chat or with `-p` |
| Replace the base instructions | `--system-prompt` with text or the name of a file |
| Add text at the end | `--append-system-prompt` with text or the name of a file, as often as you like |
| Leave out the project files | `--no-context-files` or `-nc` |

`codedive prompt` and `codedive skills` accept `--json` and `--cwd DIR`. They start no session and contact no provider. The output of `codedive prompt` contains your project files, so treat it as private.

Codedive leaves out a file it cannot read or parse and names it above the chat. A change to a project file takes effect in the next session. See [prompt files](crates/codedive-prompt/README.md) and [skill folders](crates/codedive-skills/README.md) for the exact locations and limits.

## Tool permissions

> Codedive runs the model's Python code, shell commands and edits with your user permissions. Its worker and interpreter processes are **not** a security sandbox. Allow them only if you trust the provider and your projects, or run Codedive in an isolated environment.

Print mode and live chats run the same tool loop. Until you [allow more](#chat-in-a-terminal), the model can call only `echo`, `list_files` and `read_file`. Print mode never asks. For unattended runs, write the permissions to the private `settings.json` yourself. File access covers visible regular files directly in the project root, excluding links. Reads accept up to 512 KiB of UTF-8. Results go back to the provider. See [running shell commands](docs/shell.md) for the private setting, job handles, output limits and crash behavior.

To let the model edit project files, see [file tools and read tracking](docs/cells.md#enable-file-tools). This requires explicit permission. You can use the file tools without Python.

To disable the built-in file tools, shell and cell execution, use this object in your private Codedive `settings.json`.

```json
{
  "tools": {
    "allowEdit": false,
    "allowShell": false,
    "deny": ["list_files", "read_file", "python_repl"],
    "maxRequests": 12
  }
}
```

The limit counts all provider requests for one prompt, including the first and final calls. By default the client continues until the model finishes or you cancel. Set an explicit limit for metered providers. When a reply uses the last request, the client records tool requests as refused and exits the turn with an error. Denied tools are omitted from the request. Unknown, malformed and truncated calls produce errors that the model can correct. Only the final answer goes to stdout.

Print and interactive turns share the same retry policy. By default Codedive can retry an eligible HTTP 429 up to three times. Set `retry.maxRetries` in `settings.json` to change the limit or set `retry.enabled` to `false` for a single attempt. Every attempt counts toward `tools.maxRequests` and can incur provider charges. A retry resends the model request with its saved tool results. The retry never runs a completed tool batch again. If a retried response reissues a completed call with the same ID, tool name and argument bytes in the current turn, Codedive refuses the new batch. A later uninterrupted reply can request the same action again. This check cannot identify equivalent commands with different arguments or IDs.

An interrupted stream that has shown tool data in any choice cannot trigger an automatic resend. Context overflow is separate from transient throttling. With compaction enabled, a qualifying length rejection can still lead to a shorter request. The session total includes reported tokens from discarded attempts and shows how many reports are missing. Retry receipts omit the draft and tool arguments. The latest response count covers only that response.

A failed request can still report usage. Codedive keeps the last valid cumulative report through the end of the response, including a usage trailer. An explicit total takes precedence over a checked sum of input and output. A known total can have an unknown breakdown. The journal marks missing components with `usageSplitKnown: false` so numeric placeholders stay distinct from measured zero.

Cancelling during a retry delay discards the failed attempt's preview. The usage receipt stays in the session. Cancelling an active stream keeps the partial answer you saw.

If the worker stops while waiting to retry, recovery keeps the previous charge without adding another missing report. Immediately before starting a saved retry, the worker records its intent to send. After that point a crash can leave the actual send uncertain, so recovery counts a missing report unless the answer was saved. Older receipts without a wait marker use the same conservative rule. Reopening the session never resends the interrupted request automatically.

Codedive identifies itself as Codedive and does not impersonate another client. Gateways can omit the function type or ID or end a complete call with `stop`. A missing ID is generated deterministically from the request and the call order. The server can reuse a call ID in a later reply. Duplicate IDs within the same reply are rejected. A clean `[DONE]` can finish a complete streamed call. A lost stream without a finish signal cannot. The deprecated singular `function_call` field is unsupported and any non-null value stops the turn. Each tool still requires complete JSON matching its schema. Codedive never fixes a backslash escape, adds a missing quote or executes a payload marked `INVALID_JSON`. Even a valid-looking prefix stays inert after truncation. The error includes the original arguments with known credentials redacted. Later requests replace broken arguments with `{}`, because many servers refuse a conversation that contains broken JSON.

The optional [Python cell runner](docs/cells.md#use-stock-cpython-311) exposes `python_repl` to the selected model. It uses your CPython 3.11 installation and a separately built Rattle extension. The first start finds both if `python3.11` is on your `PATH` and the extension is in a `cells-311` folder next to the `codedive` program. It skips a `python3.11` that lies in the current project or is reached through a link there. Saved live sessions can [recover data after a restart](docs/cells.md#recover-python-variables). Code-bearing object recovery requires a separate, explicit opt-in. The default installation needs no Python. A missing configured interpreter or extension removes this tool from the model request.

**Only enable cells in a trusted, isolated environment.** A model can run arbitrary code with your account's permissions. Denying a host function does not restrict what Python itself can read or run. The [architecture notes](docs/ARCHITECTURE.md#optional-python-execution) list the dependencies and unproved interfaces.

### Differences from Prime Agent

Codedive rejects a non-null legacy `function_call` envelope, even if it contains printable text. Prime Agent 0.10.10 can print that text without running the legacy function. Use the modern `tool_calls` list. A provider that sends malformed arguments receives a tool error with the original input. The client never silently repairs the code.

## Continue a conversation

Each print command starts a new conversation unless you choose another mode. To keep the exchange in memory, add `--no-session`. That option still sends tool results to the provider. A configured cell or shell can still write files. Shell launches always leave a private process receipt. After configuring your provider, try two turns in the same project directory.

```sh
codedive --offline -p 'Summarize the build requirements.' @SPEC.md
codedive --offline --continue -p 'Which requirement affects the build machine?'
```

Use `--continue` to open the most recently modified chat for the current project. Without a match it starts a new chat. Use `--resume ID` or `--resume PATH` for a specific transcript in the same sessions directory. Its header must identify the same project path.

* The private directory defaults to `~/.codedive`. Its `sessions/` folder contains one version 3 JSONL file per chat. The first line contains the session ID and project directory. New chats use the ID as the filename stem. Imported Prime files can keep their original names. If multiple files in the project have the same ID, pass the exact `.jsonl` path. Only regular files with a single link inside the private sessions directory are eligible. The directory must be private to the user. Provider configuration inherited from another client does not change the storage directory.
* Transcripts can include prompts, file contents, images, answers, thinking text and provider errors. Use a trusted local filesystem. Keep private data out of version control. The model and screen follow the final record back through its parents. Unrelated branches stay on disk. Unknown records preserve the links and their original spelling. A provider failure keeps its prompt and excludes the failed answer from future requests. A user interruption keeps the visible answer. Reopening a chat does not resubmit an interrupted request. Previously queued prompts can still run.
* Writers coordinate through a Prime-compatible owner record under `session-leases/`. Mutual exclusion requires a shared canonical filename, lease directory and Linux PID namespace, with all writers observing the same protocol. Do not open a live transcript from a separate container or machine.
* The writer syncs completed records and repairs a torn final line on reopen. A broken link or a damaged middle row produces a warning. Inspect the original file before relying on incomplete history. The client syncs tool requests before execution and results before the next provider call. A missing result after interruption becomes an unknown outcome in future requests. Check the underlying effect before asking the model to repeat it. A save failure in print mode returns an error without printing an unconfirmed answer.

## Keep a session open

Start a foreground session in your project. Add `--continue` to reopen the most recent conversation.

```sh
codedive session serve --offline --base-url http://127.0.0.1:8080/v1 --model example-model
```

The first output line gives the session ID, process ID and local Unix socket. In a second terminal, use an interactive Unix socket client such as `socat - UNIX-CONNECT:"$socket"`, setting `socket` to the announced address. After the initial snapshot, send a single line.

```json
{"type":"prompt","text":"Give me an example of a pure function."}
```

* `accepted` identifies a turn whose prompt was saved. `queued` identifies a waiting prompt saved in the private state directory. Reopening the same session with the original provider, model and tool settings runs unparked prompts in queue order. Print mode refuses to overtake them. An interrupted prompt that already started is never sent again automatically. Each submission gets a distinct number, even when two clients send the same text. At most 32 turns wait behind the current turn. Check for an `error` reply or a storage `warning`.
* `start` begins a new answer. Append the text in each `delta`. Keep `thinking` text and `tool` previews separate from the answer. A `toolResult` carries the call ID, name, text and error flag after the result is saved. A `done` event includes the save status, any error, the truncation flag and the token count if known. A provider failure keeps the user prompt in future requests and leaves the failed answer in the log. A user interruption records `stopReason` as `aborted` and keeps visible text in context. Partial tool calls cannot run.
* A `snapshot` replaces your view through its `seq`. It carries the current prompt and answer, queue size and the latest saved completion number (`completedSeq`). Apply subsequent events in sequence. Slow readers can receive a fresh snapshot. Disconnecting leaves the turn running. Reconnect to the same socket while the process is live.
* A replacement process starts a new sequence. Open its socket from the current listing and read the snapshot before submitting anything. A non-null `interrupted` value is the ID of a single plain prompt you may explicitly send again with `{"type":"retry","id":"ROW_ID"}`. The first successful admission consumes this offer and emits `retried`. Another client using the same ID gets an error. The offer expires with this process. Check the history if the acknowledgement was lost.
* A prompt can select `"streamingBehavior":"steer"` or `"streamingBehavior":"followUp"`. The socket defaults to follow-up. A grouped `start` has the first turn number plus a `group` of additional numbers. One answer serves the group. Its other `done` events carry `batchTurn` and refer to the same usage.
* Send `{"type":"get_queue"}` to inspect `steering`, `followUp` and `parked` in the reply's `data`. The same object appears as `queue` in snapshots and sequenced `queue_update` events. To edit a particular waiting prompt use `{"type":"mutate_queued_message","lane":"steering","index":0,"turn":2,"expectedText":"old","mutation":{"type":"replace","text":"new","lane":"followUp"}}`. Check for `data.status` of `applied` or `rejected`. Other mutations are `{"type":"delete"}` and `{"type":"move","direction":-1}`. Indexes start at zero. Use direction 1 to move down.
* Send `{"type":"cancel","turn":1}` to cancel one turn. `{"type":"abort"}` also parks waiting prompts across restarts. Use `{"type":"resume_queue"}` to run them. `{"type":"abort_and_send_queued"}` stops the active turn and sends the current steering group together once. Send `{"type":"shutdown"}` when the session is idle to close it.
* Send `{"type":"compact","instructions":"Keep the build errors"}` to an idle saved chat. The caller receives `compactStarted` on admission. The session publishes `compacting` and then `compacted` or `compactFailed` with the outcome in `message`. The `manual` flag distinguishes these from automatic compaction.
* Send `{"type":"btw","text":"What changed?"}` and wait for a private `sideStarted`, then a `sideResult` with `text` and `error`. Use `{"type":"btw_cancel"}` to receive a cancelled result. Use `{"type":"btw_close"}` to discard the thread, including a pending request, and receive `sideClosed`. These replies have no public sequence number.
* Request a local panel with `{"type":"info","command":"session","argument":""}`. Other values include `context`, `system-prompt`, `copy` and `name`. A name change requires an argument. Only an explicit terminal `/copy` initiates clipboard output.
* Send `{"type":"shell","command":"pwd","excludeFromContext":true}` to an idle session with shell access. Wait for `shell_started`, stream the turn's `delta` events, then replace the preview with `shell_result` and wait for a saved `done`. A stop emits `shell_stopping`. Never resend a command after losing a reply without checking its effects.
* A storage warning can leave visible text awaiting a file sync. Free space on the same filesystem and keep the session open. The server retries without resending the request. Wait for a saved completion before closing the process. A prompt already started can remain interrupted. Reopen the same session to process saved waiting prompts.

The socket serves at most 64 clients and accepts UTF-8 JSON lines up to 128 KiB including the line feed. A partial line expires after 10 seconds from its first byte. Set `--message-timeout-ms` to 1 through 60000 to change that deadline. Keep the directory private. Other processes running as the same user can access this chat.

### Add a cell program

A session can keep a trusted external program alive for successive code requests. Cells are disabled by default. Only your private Codedive settings can select an executable. The session socket supports cell execution, interruption, file reads through host callbacks, snapshots and explicit restore. See [the cell protocol](docs/cells.md) for configuration, the scope of host permissions and a worked sequence. A cell program has your account's privileges.

## Manage several live chats

Start the session manager in one terminal. This example uses an OpenAI-compatible HTTP server on port 8080. Replace `example-model` with its model ID. Use the same private directory in both terminals.

```sh
export CODEDIVE_HOME="$HOME/.codedive"
codedive serve --local 8080 --model example-model
```

From another terminal, open a chat and get its socket.

```sh
export CODEDIVE_HOME="$HOME/.codedive"
codedive open --json
codedive list --json
```

`open` returns `activeSessionId`, `socket` and `pid`. Connect a client to that socket using the JSON lines protocol above. `list` returns the manager PID and an array named `sessions`. Each live session runs in a separate process. A print command can run at the same time. Only one process may write a given chat.

* To connect a terminal to an existing worker, run `codedive [--socket PATH] attach [--] ID [--sync] [--catalog]`. To request a socket record, use `codedive open --resume ID --json`. If that chat is no longer live, the manager starts it from the saved transcript. If a reply to `open` is lost, check `list` before starting another chat.
* If imported files share an ID, select one with `codedive open --resume PATH --json`. Only one file with that ID can be live in the same state directory. A busy session keeps its ID even while absent from the list. Wait for the owner to exit before opening another copy. Leave the files under `session-owners/` in place. The kernel releases the locks when their owners exit.
* Use `codedive stop ID` to stop one chat or `codedive shutdown --force` to end all live chats in the directory and stop the manager. Wait for saved completions first. These commands can interrupt an active turn and discard queued input. They leave the saved files in place.
* The default management socket is `$CODEDIVE_HOME/door.sock`. Use `--socket /absolute/private/path` before the command to choose another socket for all clients. Only use a directory you control. Keep the same state directory for a given socket.
* An open terminal detects a manager crash and makes up to five attempts with increasing delays to rejoin its live worker through a replacement manager. The retry count resets after 30 seconds of continuous attachment. The direct stream stays open and the terminal never resends a prompt during this recovery. Explicit shutdown ends the watch. For this mode, set up a local model in the provider files first. Command-line settings from an earlier manager are lost after a restart. Existing session processes survive the manager and appear again in `list`. An unresponsive chat may be absent until it responds.
* For a worker it started, the manager observes the actual exit status. On abnormal exit it retries after 250 ms, 1 s, 2 s, 4 s and 8 s. Each failed launch uses one attempt. A worker running for 30 seconds resets that count. Each attempt checks the original project directory and session file identities. `stop ID` cancels a pending delay. After five failures or an uncertain startup, check `list` and reopen a stopped session with `ui --resume ID`. A replacement manager can list surviving workers but cannot observe their child exit status.
* When a profile names an environment variable, start the manager with that variable available. The automatically started manager carries only the selected profile credential into its workers, alongside basic runtime settings. The manager keeps the selected provider directory separate from the session directory when you use Prime-compatible settings. A change to that profile's endpoint or key name requires restarting the manager. Restart it after rotating a credential. Use a trusted account and keep this directory private.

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

Bun 1.3.14 runs the external, loopback-only integration tests. They use synthetic replies and require no account. The optional extended runs cover interrupted writes, contention, long requests and live reconnects.

```sh
bun crates/codedive-cli/probe/offline.ts "$bin"
bun crates/codedive-cli/probe/init03.ts "$bin"
bun crates/codedive-cli/probe/print.ts "$bin"
bun crates/codedive-cli/probe/print-wire.ts "$bin"
bun crates/codedive-cli/probe/fields.ts "$bin"
bun crates/codedive-cli/probe/session.ts "$bin"
bun crates/codedive-cli/probe/lease.ts "$bin" --extended
bun crates/codedive-cli/probe/recovery.ts "$bin" --extended
bun crates/codedive-cli/probe/durability.ts "$bin"
bun crates/codedive-cli/probe/context.ts "$bin" --extended
bun crates/codedive-cli/probe/events.ts "$bin" --extended
bun crates/codedive-cli/probe/turn.ts "$bin"
bun crates/codedive-cli/probe/queue.ts "$bin" --extended
bun crates/codedive-cli/probe/coexist.ts "$bin"
for source in home state local compat fallback; do
    bun crates/codedive-cli/probe/profile.ts "$bin" "$source"
done
bun crates/codedive-cli/probe/early.ts "$bin"
bun crates/codedive-cli/probe/terminal-options.ts "$bin"
bun crates/codedive-cli/probe/typing.ts "$bin" --extended
bun crates/codedive-cli/probe/first-start.ts "$bin"
bun crates/codedive-cli/probe/guard.ts "$bin" --extended
bun crates/codedive-cli/probe/scroll.ts "$bin" --extended
bun crates/codedive-cli/probe/slow.ts "$bin"
bun tests/cell/cell.ts "$bin"
bun tests/cell/turn-loop.ts "$bin"
bun tests/cell/tool-policy.ts "$bin"
bun tests/cell/replay.ts "$bin"
bun tests/cell/live-tools.ts "$bin" --extended
bun crates/codedive-cli/probe/waiting.ts "$bin"
bun crates/codedive-cli/probe/steer.ts "$bin"
bun crates/codedive-cli/probe/system.ts "$bin"
bun crates/codedive-cli/probe/steer-screen.ts "$bin"
bun crates/codedive-cli/probe/saved-screen.ts "$bin"
# Run directly under a reaping init with pidfds and a private Linux PID namespace
bun crates/codedive-cli/probe/identity.ts "$bin"
# Each command needs a separate disposable Linux PID namespace with
# an init process, loopback only and Bun as the direct child of init.
bun crates/codedive-cli/probe/attach.ts "$bin" "$PWD/bench/c01-runner/pty.ts"
bun crates/codedive-cli/probe/attach-many.ts "$bin" "$PWD/bench/c01-runner/pty.ts"
# In an isolated Linux PID namespace with strace available
bun crates/codedive-cli/probe/finish.ts "$bin"
bun crates/codedive-cli/probe/notices.ts "$bin"
# Requires Linux pidfd support to interrupt only the fixture supervisor.
bun crates/codedive-cli/probe/loss.ts "$bin"
bun crates/codedive-cli/probe/stop-shell.ts "$bin"
bun crates/codedive-cli/probe/shell.ts "$bin" --extended
bun crates/codedive-cli/probe/shell-owner.ts "$bin"
```

To check the shell launch gate separately in the Linux build workspace, run `bazel run //crates/codedive-cli:gated_job_probe`. It checks that an aborted or oversized input cannot execute a command and that a complete input reaches the command once.

Test the optional native extension with the [Python and CLI probes](docs/cells.md#test-the-native-runner). The cell test in the standard suite uses a deterministic peer under `tests/cell` and requires `/usr/bin/python3` version 3.10 or newer. It exercises protocol handling and recovery. It never installs the peer or evaluates arbitrary code.

Run the manager crash probes inside a disposable Linux container with an init process, a private PID namespace, read-only `/sys` and networking disabled. Run `bun crates/codedive-cli/probe/door-resume.ts "$bin" "$PWD/bench/c01-runner/pty.ts"` directly under init to kill the manager mid-answer and verify automatic recovery, uninterrupted output and clean shutdown. Run `bun crates/codedive-cli/probe/door-race.ts "$bin" --early-bind` directly under that init to check delayed socket readiness and response loss. A read-only list retries once if the connection closes without any reply bytes. A partial response or a failed mutation requires explicit reconciliation. Use `bun crates/codedive-cli/probe/door.ts "$bin" --extended` and `bun crates/codedive-cli/probe/restart.ts "$bin"`. Use the same isolated setup to check session recovery.

```sh
bun crates/codedive-cli/probe/worker-crash.ts "$bin"
bun crates/codedive-cli/probe/retry-crash.ts "$bin"
bun crates/codedive-cli/probe/retry-cancel.ts "$bin"
bun crates/codedive-cli/probe/worker-guard.ts "$bin"
bun crates/codedive-cli/probe/worker-retry.ts "$bin" "$PWD/bench/c01-runner/pty.ts"
bun crates/codedive-cli/probe/side.ts "$bin"
bun crates/codedive-cli/probe/compact.ts "$bin"
bun crates/codedive-cli/probe/compact.ts "$bin" --extended
bun crates/codedive-cli/probe/slash-pty.ts "$bin" "$PWD/bench/c01-runner/pty.ts"
bun crates/codedive-cli/probe/bang-pty.ts "$bin"
bun crates/codedive-cli/probe/reconnect.ts "$bin"
bun crates/codedive-cli/probe/list-pty.ts "$bin" "$PWD/bench/c01-runner/pty.ts"
bun crates/codedive-cli/probe/list-pty.ts "$bin" "$PWD/bench/c01-runner/pty.ts" --extended
bun crates/codedive-cli/probe/choose.ts "$bin"
bun crates/codedive-cli/probe/switch.ts "$bin"
bun crates/codedive-cli/probe/files-pty.ts "$bin" "$PWD/bench/c01-runner/pty.ts" --extended
```

The probes require Linux process descriptors and a private writable temporary directory. They interrupt only the manager or worker they started and verify request counts at a loopback provider. A separate writable tmpfs at `/other` exercises cross-filesystem recovery. The additional `capacity.ts` probe takes the same executable path and requires an empty disposable 4 MiB tmpfs at `/budget`. It fills that filesystem on purpose. For Linux glibc requirements and the system interface checks, see [process and terminal support](crates/codedive-sys/README.md).

For a functional replay of all five client scenarios with the pinned model
catalog, run the [C01 smoke check](bench/c01-runner/README.md#exercise-the-native-client).

To install, copy the built executable to an unused destination on your path. For Python, put the [extension](docs/cells.md#use-stock-cpython-311) next to it as `cells-311`. If your path holds only a link, the folder belongs next to the real file. Replace only an installation you own. Remove the copies to uninstall. Keep or back up your configuration separately.

The terminal probes require Linux x86-64, a working `/dev/pts`, Bash, `setsid`, `stty` and glibc with PID file descriptor wrappers. They signal their own processes inside a disposable environment. The external CI job checks the Rust dialect with a pinned `rustc` and runs unit tests and local probes. The product build uses Rattle. See [SPEC.md](SPEC.md) for the roadmap and [LICENSE](LICENSE) for the license.
