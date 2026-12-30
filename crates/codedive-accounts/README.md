# Accounts

This library supplies account state and provider exchanges to a host. It has no network or credential discovery on startup. The standalone probe uses synthetic grants and a local TCP peer. Run with the pinned Rattle toolchain.

```sh
bazel build //crates/codedive-accounts:accounts_policy
bazel test //crates/codedive-accounts:accounts_test
bazel run //crates/codedive-accounts:accounts_probe
```

## Host integration

1. Pass a private, serialized `codedive_keys::KeyStore`, a `Transport` and application-owned `Clients` to `Accounts::open`. Leave a client ID empty to disable its device flow. Each account is a provider and a local integer slot. Slots are independent across providers. Never use credentials or remote names as slot labels.
2. Render `view("/login", now)` for all supported methods and `view("/logout", now)` for stored accounts. An asterisk marks the selected account. The view contains fixed labels, slot numbers and state. Treat `Prompt` separately as one interactive challenge. Keep its URL and code out of logs.
3. Use Unix seconds throughout. For GitHub Copilot and xAI call `begin_device`. Display the prompt and call `poll` at the indicated time. Pass an unused decrypt callback for device grants. A pending result gives the next poll time, including any server backoff. Cancel with `cancel`. No background task polls on its own.
4. For Prime Inference generate an ephemeral RSA key pair with a trusted host crypto library. Pass the public PEM to `begin_prime`. Display the returned URL. At `poll`, base64-decode and decrypt the result using RSA-OAEP with SHA-256 and MGF1-SHA256 in the caller's callback. Destroy the private key when done. For a previously supplied Prime key or an xAI API key call `sign_in` directly.
5. Use `select` to change the active slot. `models` fetches the account's live list. `Provider::descriptor` includes the offline model IDs from Prime Agent v0.10.10. `chat` makes one request for a Chat Completions model. Select the appropriate provider codec separately for other wire formats.
6. `logout` cancels a pending prompt and removes only that account's local grant. A failed write revokes in-memory access and reports a store error. Retry the removal before reopening. Remote revocation is a separate provider operation.

## Credential boundaries

| Provider | Admission | Stored grant | Temporary access |
| --- | --- | --- | --- |
| GitHub Copilot | Device authorization and Copilot token exchange | GitHub access token | Copilot bearer, renewed five minutes early |
| xAI | Device authorization or successful API-key model listing | Refresh token or API key | OAuth bearer, renewed five minutes early or halfway through a shorter lifetime |
| Prime Inference | Browser challenge or supplied key, then explicit inference write permission from whoami | Approved key | Same key |

Durable secrets use the existing literal-key format under `account.<provider>.<slot>.<key or device>` in a mode-0600 store. Other entries are preserved. Use a separate slot for a second method or log out before changing a slot's method. Access tokens obtained from a device grant are renewed on demand after reopening. Selection lasts for the current instance. On reopen or loss of the selected grant, the lowest eligible slot wins. The host serializes independent processes that share the store.

The transport must authenticate the exact HTTPS origin, enforce deadlines and response limits, and disable redirects. Never log request headers, bodies or raw replies. The only client identity sent by this library is Codedive's own. Provider errors use typed outcomes. Successful text and model IDs containing a current grant are rejected. A refused refresh requires sign-in and does not trigger a retry loop.

## Evidence boundary

AnTT checks the policy functions against their contracts, including effect restrictions. The state projection is independent of the opaque grant for fixed public flags. Removal matches both provider and slot. Each fallback step returns a member bounded by both inputs. The endpoint predicate requires HTTPS, a pinned destination and no redirect. Sign-in requires a successful status and authorization. Parsing, URL classification, folding the account collection, rendering, persistence, HTTP and host crypto are separate runtime responsibilities.

The probe checks 22 loopback requests, exact routes, headers and form fields, a synthetic challenge opener, refresh, typed failures, the key-file mode, reopen, selection and logout. It makes no live sign-in or paid request. The main CLI and the owner's live account checks are separate.
