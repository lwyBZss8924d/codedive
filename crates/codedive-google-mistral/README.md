# Gemini, Vertex AI and Mistral

`//crates/codedive-google-mistral:codedive_google_mistral` translates common
session messages to provider requests and decodes JSON or SSE replies. The caller
owns RS256 signing, HTTP, TLS, deadlines, retries and session storage.

## Request and response

Call `Model::select(config.root(), provider, id)` on parsed `models.json`.
The model's API takes precedence over the provider's default.

| API | Endpoint | Credential |
| --- | --- | --- |
| `google-generative-ai` | Gemini v1beta models | API key in `x-goog-api-key` |
| `google-vertex` | Vertex v1 projects and locations | OAuth bearer token or `options.api_key` in `x-goog-api-key` |
| `mistral-conversations` | Mistral v1 chat completions | Bearer token |

1. Obtain the ordered `Message` views and call
   `request(&model, &messages, &options, credential)`. The result supplies
   `method`, `origin`, `path`, `headers` and `body.raw()`. Keep headers private.
   The origins are the default provider hosts. A transport using a trusted
   custom endpoint must resolve its own base URL.
2. `Options::default()` selects streaming. For Vertex set `project` and
   optionally `location` (default `global`). Pass tool definitions as a JSON
   array of objects with `name`, `description` and `parameters`. Google
   models use generation-specific thinking levels or budgets. Mistral maps
   tool IDs to nine alphanumeric characters when constructing the request.
3. Use `request.decoder(timestamp_ms)`. For complete JSON call `decode(bytes)`.
   For SSE call `stream()`, feed each byte chunk to `push` and process deltas
   in order. Call `finish()` at EOF or `Delta::Done`. Use only a successful
   final row for persistence. Stop deltas can be intermediate. Never execute
   an error row or an argument object containing `INVALID_JSON`. The latter
   carries the exact malformed arguments to return as a tool error.
4. Retain the entire assistant message from the returned `SessionRow`.
   The session writer supplies the outer row ID, parent and timestamp.
   Signed Google parts keep their boundaries, including empty signed text.
   The codec replays valid signatures only to the originating API, provider
   and model. Switching models leaves saved rows intact. Unpriced cost fields
   have `costKnown` set to false.
5. For an HTTP failure use `request.http_failure(status, bytes).retryable()` and
   `retry_after_ms(headers, now_ms)`. Start each retry with a new decoder.
   A request decoder removes its credential from provider errors. Supply
   `.with_key(key)` for a standalone decoder. Keep other provider text private.

## Vertex tokens

Load a trusted service account with `ServiceAccount::from_file(path)` or
`from_json(bytes)`. Share one account instance across callers. Set
`options.project` from `account.project_id.as_deref()` or a configured project.
Call `account.access_token(now_seconds, sign, post)` with Unix **seconds**.
The signer receives PEM bytes and the JWT signing input. Use a trusted RS256
implementation such as OpenSSL 3, reject non-RSA, encrypted and sub-2048-bit
keys without prompting, and return the raw signature. This crate has no
foreign bindings. The POST callback receives the token URI, content type and form body.
It must perform a bounded, authenticated HTTPS POST to the trusted token
endpoint and return `(status, response_bytes)` even for HTTP errors. Reject cross-origin redirects.
Plain HTTP is supported for the IPv4 loopback test peer only.

Pass the returned token directly to `request`. Keep the key, assertion, form
body, exchange response and headers out of logs. The account holds the token
only in memory and serializes refreshes. It refreshes 60 seconds before expiry
or halfway through shorter lifetimes.

## Verification

Run `bazel test //crates/codedive-google-mistral:google_mistral_test` with
the pinned Rattle toolchain. The loopback token test checks the JWT claims,
a fixture signer and concurrent renewals. Provider fixtures are synthetic
loopback recordings. Replay checks include single-byte reads, 100 tool
argument fragments and a test-only Chat Completions projection.
