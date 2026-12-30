# Gemini, Vertex AI and Mistral

`//crates/codedive-google-mistral:codedive_google_mistral` translates common
session messages to provider requests and decodes JSON or SSE replies. It uses
the system OpenSSL 3 `libcrypto` for service account assertions. The caller
owns HTTP, TLS, deadlines, retries and session storage.

## Request and response

Call `Model::select(config.root(), provider, id)` on parsed `models.json`.
The model's API takes precedence over the provider's default.

| API | Endpoint | Credential |
| --- | --- | --- |
| `google-generative-ai` | Gemini v1beta models | API key in `x-goog-api-key` |
| `google-vertex` | Vertex v1 projects and locations | OAuth bearer token |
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
   final row for persistence and tool execution.
4. Retain the entire assistant message from the returned `SessionRow`.
   The session writer supplies the outer row ID, parent and timestamp.
   Signed Google parts keep their boundaries, including empty signed text.
   The codec replays valid signatures only to the originating API, provider
   and model. Switching models leaves saved rows intact. Unpriced cost fields
   have `costKnown` set to false.
5. For an HTTP failure use `Error::Provider(status).retryable()` and
   `retry_after_ms(headers, now_ms)`. Start each retry with a new decoder.

## Vertex tokens

Load a trusted service account with `ServiceAccount::from_file(path)` or
`from_json(bytes)`. Share one account instance across callers. Set
`options.project` from `account.project_id.as_deref()` or a configured project.
Call `account.access_token(now_seconds, post)` with Unix **seconds**.
The injected function receives the token URI, content type and form body.
It must perform a bounded, authenticated HTTPS POST to the trusted token
endpoint and return successful response bytes. Reject cross-origin redirects.
Plain HTTP is supported for the IPv4 loopback test peer only.

Pass the returned token directly to `request`. Keep the key, assertion, form
body, exchange response and headers out of logs. The account holds the token
only in memory and serializes refreshes. It refreshes 60 seconds before expiry
or halfway through shorter lifetimes.

## Verification

With the pinned Rattle toolchain and OpenSSL development files installed, run
`bazel test //crates/codedive-google-mistral:google_mistral_test`.
The hosted test uses a 1 MiB foreign stack. It verifies an ephemeral RSA
keypair over a loopback HTTP exchange. Provider fixtures are synthetic
loopback recordings. Replay checks include single-byte reads, 100 tool
argument fragments and a test-only Chat Completions projection.
