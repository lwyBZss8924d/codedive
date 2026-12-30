# Streamable HTTP MCP

Use one `McpManager` per chat. Register each trusted user entry with
`manager.register(name, Client::new(Config::parse(entry)?))?`. Registration
does no networking. Pass only user-selected configuration. Combining a
project-controlled URL with a user's bearer reference could send the
credential to the wrong service.

```json
{
  "type": "http",
  "url": "https://example.test/mcp",
  "bearerTokenEnv": "MCP_ACCESS",
  "startupTimeoutMs": 20000,
  "callTimeoutMs": 60000
}
```

The URL is required. The two durations above are the defaults. Optional
`enabledTools` and `disabledTools` filter the inventory and calls, with
denials taking precedence. Set `enabled` to false to disable a server.

## Host interface

Both `direct(name, input)` and `cell(name, input)` take JSON strings and
return JSON strings. Cells also accept positional arrays.

| Function | Named input | Positional input |
| --- | --- | --- |
| `mcp.list_tools` | `{"server":"demo"}` | `["demo"]` |
| `mcp.call_tool` | `{"server":"demo","tool":"echo","arguments":{"text":"Grüße"}}` | `["demo","echo",{"text":"Grüße"}]` |
| `mcp.search_plugins` | `{"query":"issues","limit":3}` | `["issues",3]` |

A list refresh returns tools sorted by name. Calls require an advertised
tool and default to empty arguments. A result favors structured content,
then newline-joined text, then non-text blocks. An MCP error stays an error.

Search reads 69 public service records offline. IDs, endpoints, auth hints
and aliases follow the v2 directory bundled with Prime Agent 0.10.10.
Descriptions are local search terms. Exact names and IDs rank first, then
aliases, prefixes, substrings and matches across words. Ties sort by ID.
The host returns `plugins` and a null `nextCursor`, with a nonempty query,
default limit 10 and maximum 50. Use `search_plugins("", limit)` to browse
directly. Search never registers a server or grants access.

## Transport and isolation

Each operation uses HTTP/1.1 POST with a fresh connection. Initialize,
the initialized notification and all discovery pages share one startup
deadline. The negotiated protocol version and optional session ID travel
on subsequent POSTs. Each later list refresh or tool call gets a separate
deadline. A JSON-RPC message and the full inventory each have a 16 MiB
limit. Discovery rejects repeated cursors and more than 25 pages.

The HTTP reader decodes chunked bodies and SSE. After notifications the
first matching reply completes the POST, even on an open stream. A drop
before that reply or a session 404 fails the operation and clears local
session state. The next operation initializes again. A failed call can
have side effects on the server, so the client never replays it.

Bearer configuration accepts one variable name via `bearerTokenEnv`,
`bearerTokenEnvVar`, `bearer_token_env_var` or
`"headers":{"Authorization":{"env":"MCP_ACCESS"}}`. Each POST resolves it
afresh for the Authorization header. Use HTTPS outside loopback for
authenticated calls. TLS verifies the configured origin through
`codedive-tls`. Redirects, literal credentials in headers and ambiguous
credential sources are rejected. Keep credentials out of URLs and inputs.
A 401 gives local sign-in guidance. Remote challenge text, error payloads
and raw session IDs stay out of diagnostics. The client rejects literal
and JSON-escaped credential reflections. A snapshot contains only flags.

## Checks

Run `bazel test //crates/codedive-mcp-http:mcp_http_test` with the pinned
Rattle toolchain and OpenSSL 3. The hosted targets use `proved = False`.
The TLS crate owns all OpenSSL bindings. The default tests use a scripted
stream at the HTTP boundary and a real TLS client facing a handshake alert.
The hosted test target links the TLS dependency transitively.

For full HTTPS verification, set `MCP_TEST_TLS_CONTROL` to a loopback TLS
relay's control port and `MCP_TEST_CA` to its temporary public CA file.
The tests send two big-endian 16-bit values, the fixture port and connection
count. The relay returns its ephemeral TLS port in the same encoding.
It accepts that many TLS connections with a certificate for 127.0.0.1,
forwarding each to the loopback fixture only after handshake success.
This exercises JSON and SSE echo, a truncated stream with recovery and
untrusted issuer rejection. Test credentials are synthetic.
