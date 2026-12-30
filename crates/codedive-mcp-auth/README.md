# MCP sign-in and service menu

Run the library tests and the independent local server exercise with the
[repository toolchain](../../docs/ARCHITECTURE.md#toolchain-layout).

```sh
workspace/harness-tooling/repo-harness-cli bazel test //crates/codedive-mcp-auth:mcp_auth_test
workspace/harness-tooling/repo-harness-cli bazel run //crates/codedive-mcp-auth:mcp_auth_probe
```

The probe needs Linux loopback, temporary storage and OS randomness. A synthetic
browser and MCP peer check the S256 challenge, issue a grant, verify the bearer
on an echo tool, count one renewal across ten concurrent clients and exercise
device login and sign-out. It also checks a stalled peer, rejected redirects,
malformed tool arguments and both menu names. No account or external network
is required.

## Embedding

Create one `Service::new(config, parent, connect)` per unique server name from
trusted user settings. Supply a private, user-owned parent outside the workspace.
Use `Config::new(name, url)` and set the registered client ID, optional client
secret, scope string and callback port as needed. An empty ID requests dynamic
public client registration for the browser flow. Device login requires an ID.

The host owns TLS. The connector must authenticate the supplied hostname on
the supplied socket address within the remaining deadline. It must never
resolve the name again. The example below uses the hosted `codedive_tls` API.
Keep that dependency in the calling target.

```rust
use codedive_tls::{Context, Origin, Stream};
use std::{io, net::SocketAddr, time::Duration};

fn connect(host: &str, route: SocketAddr, left: Duration) -> io::Result<Stream> {
    let fail = |_| io::Error::other("TLS connection failed");
    let origin = Origin::new(host).map_err(fail)?;
    Context::system().map_err(fail)?.connect(route, &origin, left).map_err(fail)
}
```

* `menu("/mcp", &[&service])` and `menu("/plugins", &[&service])` list the
  supplied services as connected, needs-sign-in, failed or disabled.
  Pass either command to `service.act(command, action)`. Run network actions
  on a worker so an unrelated service or chat stays responsive.
* `Action::SignIn` returns `Output::Browser`. Open that URL in the user's
  browser. Call `Poll` while pending or `Paste` with the complete redirect URL.
  A single attempt owns the loopback listener, verifier, state and five-minute
  deadline. It checks the exact callback path, port, host and nonce. See
  [PKCE](https://www.rfc-editor.org/rfc/rfc7636.html) and
  [native app callbacks](https://www.rfc-editor.org/rfc/rfc8252.html#section-7.3).
* `Device` returns a verification URL and user code. Call `Poll` until the
  result changes from `Pending`. The client observes the server interval,
  expiry and [slow-down response](https://www.rfc-editor.org/rfc/rfc8628.html#section-3.5).
* `Reconnect` and `List` inspect the stored grant, renewing when due, then
  negotiate and list tools. `Call` selects an advertised tool. The positional
  cell interface accepts `mcp.list_tools` with `[server]` and `mcp.call_tool`
  with `[server, tool, arguments]`. Invalid arguments return an `INVALID_JSON`
  object with the original string. Tool calls are never retried.
* An authenticated 403 Bearer scope challenge returns `Error::ScopeRequired`
  and displays `needs-sign-in`. Review the requested permissions and explicitly
  sign in with the appropriate configured scopes. The current grant stays
  intact. Other forbidden responses return `Error::Forbidden`. A 401 removes
  only the matching grant and returns `Error::SignIn`.
* `Disable` cancels login and keeps the grant. `Enable` allows reconnection.
  `SignOut` removes the local grant. The host owns menu registration, persistence
  of enabled preferences, and any remote revocation.

## Scope of the checks

Discovery checks a [protected-resource challenge](https://www.rfc-editor.org/rfc/rfc9728.html)
or well-known location, then [authorization server metadata](https://www.rfc-editor.org/rfc/rfc8414.html)
and the [MCP OIDC alternatives](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).
It requires advertised S256 support. Only the configured origin is admitted
throughout discovery, login and renewal. This deliberately limits compatibility
with services that delegate login to another origin. HTTP requires a literal
loopback address and explicit `allow_loopback`. DNS answers are checked before
connection. HTTP redirects are rejected.

Each `mcp-<name>` directory is private (0700). Writers lock it and validate the
0600 grant file. Explicit sign-out or a new sign-in can replace a damaged
record. Readers reject malformed contents and bind the endpoint, audience, issuer, client and exchange URL.
Writers sync a new sibling before renaming. The store contains plaintext tokens
and relies on OS file protection. Keep it out of repositories and logs.

The total policy proves address ranges, admission, callback and binding
decisions, and menu transitions. Parsing, DNS, TLS, entropy, storage and
protocol effects need runtime checks. The standalone client exercises JSON
replies and the first tool page over fresh MCP sessions. The existing full
HTTP client and the shared CLI are separate integration points.
