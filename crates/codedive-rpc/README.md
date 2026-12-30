# JSON and RPC session clients

`//crates/codedive-rpc:codedive_rpc` provides the two mode handlers for a
session process. The host supplies the session transport, input, output and
print interrupt flag. Model selection, message history, provider connections
and tool execution belong to the session.

## Mode handlers

- For `--mode json`, call `json(writer, session, header, prompt, interrupted)`.
  Pass a version 3 session header as a `codedive_message::SessionRow`. The
  first line is that header. The client submits the prompt and prints events
  without RPC acknowledgements. The ordinary interrupt path signals abort
  and returns 130. It does not invent a final text delta or completion.
- For `--mode rpc`, call `rpc(input, stdout, session)`. Use a finite reader or
  set live input to nonblocking mode first. When quiet it must report
  `WouldBlock` or `TimedOut`, leaving the pump free to poll events.
  The same thread frames LF and CRLF, accepts a final command without LF,
  writes stdout and releases input on every exit. EOF waits for all
  admitted commands, the turn and its final frames.
  There is no banner or session header in this mode.

Example RPC input

```jsonl
{"id":"p","type":"prompt","message":"hello"}
{"id":"s","type":"get_state"}
{"id":"a","type":"abort"}
```

Responses carry `type: "response"`, `command`, `success`, the original
non-null `id` if supplied, and optional `data` on success or `error` on failure.
`Ok(None)` omits data. A JSON null document preserves an explicit null.
Prompt admission is acknowledged before its events. A late query response
does not prevent a later cancellation from reaching the session.

`prompt`, `steer` and `follow_up` carry a string `message`. The original
payload retains `images` and `streamingBehavior`. `set_model` uses `provider`
and `modelId`. `compact` accepts `customInstructions`. The adapter returns
the session's state, messages, model selection and other command results.
Unknown verbs get a correlated error. Blank, oversized, malformed or
ambiguous input gets a parse error and the next line can still run.
The limit is 1 MiB per input line. An oversized suffix is discarded through
the delimiter. Duplicate keys are checked recursively after escape decoding.

## Session adapter

Implement `Session::submit` as a nonblocking handoff. Dispatch
`Command::operation()` on the session control path. It maps `cancel` to
`abort` and retains the original verb for the response. The session must
interrupt any blocked provider read, close that stream and publish its
settled events. Do not wait for generation inside submit.

Return one `Poll::Response` with the original command for each admission.
Use `Poll::Event(sequence, event)` for ordered publications, `Poll::Busy`
while work is outstanding and `Poll::Idle` only after all deliveries. A
quiet connection with a held provider remains busy. The client allows
256 outstanding commands plus a reserved cancellation slot. Up to 256 early
events can wait for prompt admission. A broken transport or an out-of-order
event fails the connection.

Use `Event` constructors with common message views, or `Event::parse` for
already encoded events. Each update contains the message snapshot and a slim
`assistantMessageEvent`. Usage and stop reason stay on the assistant message.
An aborted run closes with `message_end`, `turn_end` and `agent_end` carrying
`aborted: true` on the last event. Sequence numbers belong to the transport.
`Output::forward` checks them and `Output::emit` allocates local successors.
Neither adds transport metadata to the public JSON line.

## Verification

```sh
bazel build //crates/codedive-rpc:rpc_policy
bazel test //crates/codedive-rpc:rpc_test
bazel build //crates/codedive-rpc:rpc_probe
```

The AnTT policy covers line rejection, EOF draining and sequence order.
The tests exercise the stream, including normalized Prime v0.10.10 event
traces and live loopback sockets. Cancellation timing ends when the held
peer observes EOF.

The standalone `rpc_probe --mode rpc PORT` and
`rpc_probe --mode json PORT PROMPT` exercise stdio against a local test
session on IPv4 loopback. The port is a probe argument only. In print mode
the fixture sends the header first. The probe forwards JSON commands.
The fixture acknowledges each with `{"success":true}` and optional `data`
or replies with `success: false` and an error. Tagged replies match decoded JSON
IDs, including escaped strings and exact decimal values. Stdout uses the
original command's ID spelling.
Untagged replies must arrive in submission order. Each admission has a
three-second deadline. The fixture sends `{"seq":1,"event":{"type":"agent_start"}}`
and subsequent events, then `{"idle":true}` after the last event. Prompt,
steer and follow-up admissions default to busy. An explicit `busy` flag can
override that default.
