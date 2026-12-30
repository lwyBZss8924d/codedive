# A2A over HTTP

`codedive_a2a` runs the HTTP listener and task registry for `--mode a2a`.
The CLI or daemon supplies an `Agent` implementation. This package includes a
test-only echo agent so a client can exercise the protocol offline. The main
CLI still needs to call this library and provide its session owner.

## Try a conversation

Build with the repository's pinned Rattle toolchain on Linux x86-64.

```sh
bazel test //crates/codedive-a2a/...
bazel run //crates/codedive-a2a:a2a_probe -- --mode a2a
```

The probe prints its address and stops on a newline or end of input. Keep it
running in one terminal. From another, read the card and send a message.

```sh
curl -sS http://127.0.0.1:7800/.well-known/agent-card.json
curl -sS http://127.0.0.1:7800/ -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"message/send","params":{"message":{"messageId":"m1","role":"user","contextId":"review","parts":[{"kind":"text","text":"hello"}]}}}'
```

The first answer is `1: hello`. On the same context, stream a second turn.
The fixture emits `2: ` immediately and waits up to 30 seconds on `hold`.

```sh
curl -sSN http://127.0.0.1:7800/ -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"message/stream","params":{"message":{"messageId":"m2","role":"user","contextId":"review","parts":[{"kind":"text","text":"hold"}]}}}'
```

In a separate terminal, cancel using the task ID from the first SSE frame.
For a fresh probe with just these two turns the ID is `task-2`.

```sh
curl -sS http://127.0.0.1:7800/ -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tasks/cancel","params":{"id":"task-2"}}'
```

The last status event has `state: canceled` and `final: true`. Use `tasks/get`
with the same parameters to retrieve the final snapshot.

## Binding and access

`Server::from_args` accepts `--mode a2a`, an optional numeric `--a2a-host` and
`--a2a-port` (zero requests an ephemeral port). The default is
`127.0.0.1:7800`. Alternatively use `Server::bind` with a numeric socket
address. Supply the token as a separate argument. The probe reads
`CODEDIVE_A2A_TOKEN` if set.

Only loopback may omit the token. A configured token must contain 1–1,024
visible ASCII bytes without spaces. Every route, including discovery,
then requires a single `Authorization: Bearer TOKEN` header. Comparison
uses the full padded buffer and accumulates byte differences. The token
identifies a single trust domain. Anyone with access can see all tasks.
The listener refuses browser origins and foreign hosts on loopback. HTTP
is unencrypted. Use a trusted transport with TLS for remote traffic.

## Protocol

Both `/.well-known/agent-card.json` and `/.well-known/agent.json` serve
discovery. Send JSON-RPC 2.0 to `POST /` with a request ID, JSON content
type and content length. Each connection carries one request. The limits
are 16 KiB of headers and a 4 MiB body. Input parts are plain text joined
by newlines. Output is Markdown.

| Operation | A2A 1.0 with `A2A-Version: 1.0` | Earlier methods without a version header |
| --- | --- | --- |
| Send | `SendMessage` | `message/send`, `tasks/send` |
| Stream | `SendStreamingMessage` | `message/stream`, `tasks/sendSubscribe` |
| Rejoin a live task | `SubscribeToTask` | `tasks/resubscribe` |
| Get | `GetTask` | `tasks/get` |
| Cancel | `CancelTask` | `tasks/cancel` |

The 1.0 binding uses `ROLE_USER`, `messageId`, ProtoJSON task states and
a `task` wrapper on send. Set `configuration.returnImmediately` to true
for an early reply, or `configuration.blocking` to false on older sends.
A stream opens with a task snapshot. Append artifact chunks only when
`append` is true. The last artifact replaces the streamed text. Disconnecting
leaves the task running. Rejoin it or read the retained result.

## Session ownership

Implement `Agent::open` to create or attach a session and `Agent::run` to
execute a turn. Call `Turn::emit` for each delta. Use `Turn::cancelled` or
`Turn::wait_cancelled` between steps and interrupt provider I/O promptly.
Cancel wakes waiters immediately and rejects late output. Worker exit is
cooperative. Keep I/O waits below the cancellation budget. Run
`Server::serve` once and set its stop flag to cancel and drain before exit.

A context runs one turn at a time, in order. A successful session stays
resident for follow-ups. Release an idle session with `Server::close_context`
or the `contexts/close` extension with `params.contextId`. A canceled or
failed worker with no queued turns releases its slot on exit. At 64 live
contexts a new context receives error `-32603` with
`data[0].reason = CONTEXT_LIMIT_REACHED`. Existing contexts, lookup and
cancellation remain available. Separate bounds are 160 connections, 512 live
tasks, 32 tasks per context, 128 KiB each for prompt and output, and 256
retained terminal tasks. Task snapshots live in memory for this server run.

## Evidence boundaries

AnTT checks the bind and authorization decisions, the exact admission
threshold and the refusal string. The inputs to those decisions include
the address classification, token match and synchronized registry count.
Socket tests cover their integration, including split requests, concurrency,
cancellation, slot reuse and disconnected subscribers. Timing, the network
stack and the supplied agent's behavior are outside the policy proofs.
