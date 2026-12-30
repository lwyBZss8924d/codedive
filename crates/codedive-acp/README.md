# ACP editor bridge

Use `codedive_acp::acp(input, output, events, commands, multi_attach)` for
`--mode acp`. The first pair carries editor JSON-RPC 2.0. The second pair
reads stdout and writes stdin of the session RPC handler. The session owns
the model, tools, leases and journal. The converter only frames and translates
messages. CLI option dispatch and session startup belong to the host.

A host with its own I/O pump can use `Bridge::new(output, commands, multi_attach)`
and pass complete frames to `client_line` and `rpc_line`. Pause editor reads
while `opening()` is true. Keep reading during a prompt so cancellation can
reach the session. After editor EOF, drain until `busy()` is false. Discard
the connection on I/O errors or a broken RPC stream.

The supplied pump owns both readers and starts no threads. Use finite
readers or set live readers to return `WouldBlock` or `TimedOut` when quiet.
Use bounded writes. It accepts LF, CRLF and a final unterminated frame.
Editor and RPC command lines have a 1 MiB limit. Session replies and events
have an 8 MiB limit. A bad editor line returns a parse error (-32700) or
invalid request (-32600). The next line can still run.

## Editor exchange

Each line below represents a separate editor message. Use the session key
returned by the server and wait for the prompt result before loading a
different session.

```jsonl
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/work","mcpServers":[]}}
{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"example","prompt":[{"type":"text","text":"Inspect this file"}]}}
{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"example"}}
{"jsonrpc":"2.0","id":4,"method":"session/load","params":{"sessionId":"saved","cwd":"/work","mcpServers":[]}}
```

ACP v1 initialization advertises loading, images and embedded context.
Requests before initialization return `RequireInitialized`. String IDs match
after escape decoding. Decimal IDs match exactly. Replies echo the original
token. Missing and null IDs are notifications. Unknown requests receive
-32601. Invalid parameters receive -32602. This bridge accepts text, image,
text resource and resource link prompt blocks. It rejects nonempty editor
MCP configurations and does not advertise configuration or list methods.

## Session owner contract

| ACP | RPC command | Successful RPC data |
| --- | --- | --- |
| `session/new` | `new_session` with `cwd`, `multiAttach` | `sessionId`, `lease` |
| `session/load` | `switch_session` with `cwd`, `multiAttach`, `sessionPath` | Matching `sessionId`, `lease` and optional `messages` |
| History after load | `get_messages` when omitted above | `messages` array |
| `session/prompt` | `prompt` with `message` and optional `images` | Admission, followed by ordered events through `agent_end` |
| `session/cancel` | Untagged `abort` | Acknowledgement in either order relative to `agent_end` |

Send one `type: "response"` frame per command with matching `command`, `id`
when present, `success` and `data` or `error`. The RPC session must resolve
`sessionPath` as a saved catalog key in the selected project. It must
atomically acquire or join the existing writer and preserve the old binding
on refusal. The editor cannot enable multi-attach. Use these lease results.

* `exclusive` confirms the session acquired sole ownership.
* `joined` confirms attachment through the existing owner. This requires
  multi-attach and a session transport that scopes events and aborts to the
  admitted editor turn. A shared abort carries `sessionId` and `promptId`.
* `terminal` indicates an occupied session with no attachment. This or an
  RPC failure with `error: "BusyInTerminal"` yields a JSON-RPC error with
  `data.reason` set to `BusyInTerminal`. Missing lease evidence fails closed.

One connection has one current binding and at most one pending prompt.
Loading replaces an idle binding. History is emitted as `session/update`
notifications before the load response. Live updates translate text,
thinking, tool execution and status events. Malformed argument strings are
preserved in `INVALID_JSON`. The bridge never executes a tool. An admitted
cancellation yields one prompt reply with `stopReason` set to `cancelled`
after settlement. Wrong-session, idle and repeated cancels have no effect.

## Checks

```sh
bazel build //crates/codedive-acp:acp_policy //crates/codedive-acp:acp_probe
bazel test //crates/codedive-acp:acp_test
```

`acp_probe --mode acp PORT [--multi-attach]` connects to a test RPC peer
on IPv4 loopback. The port is specific to the probe. Use a public ACP client
over the probe's stdin and stdout. Exercise both lease outcomes with the
same saved file and verify that a second writer cannot acquire it.

The total AnTT policy covers initialization, lease decisions, cancellation
and settlement. Tests exercise the converter and transport. The policy
assumes the session owner reports grants truthfully and enforces ownership.
