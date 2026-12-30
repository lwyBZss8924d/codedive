# Responses wire converter

`codedive_responses` converts borrowed `codedive_message::Message` history into
a POST and converts JSON or server-sent events back into an assistant
`SessionRow`. It performs no network or file access. The caller supplies the
trusted origin, credentials, account ID and clock.

| `models.json` API | Default request target | Authentication |
| --- | --- | --- |
| `openai-responses` | `/v1/responses` | Bearer |
| `azure-openai-responses` | `/openai/v1/responses?api-version=v1` | `api-key`, or Bearer with `entra` |
| `openai-codex-responses` | `/backend-api/codex/responses` | Bearer and `chatgpt-account-id` |

## Send a turn

Use `Model::select(config.root(), provider, id)` for a provider with a
`models` array, or `Model::new(api, provider, id)` for an already selected
model. A model-level API overrides its provider. A configured base URL can
include a gateway prefix. Use the same origin in the transport. The request
contains only the path and query. Azure puts the deployment in the body’s
`model` field. Set `Options::api_version` to override the query version.

Pass `request(&model, &history, &options, credential)` the active history in
order, plus an optional system prompt and a JSON array of tools with `name`,
`parameters`, optional `description` and `strict`. Send `method`, `path`,
`headers` and `body.raw().as_bytes()`. Keep headers and bodies out of logs.
Requests set `store: false` and request encrypted reasoning on reasoning models.
OpenAI and Codex default to the standard service tier. Set `Options::service_tier`
to override it. Azure and GitHub Copilot omit this field. The prompt cache
key defaults to the supplied session ID. Codex always streams over SSE,
omits `max_output_tokens` and requires `account_id`. It sends guidance in
`instructions` or as developer input for GPT-6.2 and later.

## Receive and replay

* For JSON use `request.decoder(now_ms).decode(bytes)`. For SSE call
  `request.decoder(now_ms).stream()`, pass each body slice to `push`, then
  call `finish()` at EOF. An HTTP reader that already frames SSE can call
  `event(name, data)` instead. Each event supports up to 16 MiB of data.
* Deltas use provider output indices. Display text and thinking as they
  arrive. Buffer tool input for display only. Execute calls from the final
  row only after `Stop::ToolUse` and application tool validation. Reject
  `INVALID_JSON` arguments. Length-limited calls are retained for diagnostics.
* Continue reading after `Delta::Error`. A following `response.failed` can
  supply final usage. A bare `[DONE]` cannot complete a truncated turn.
  `Error::retryable()` distinguishes interrupted input from protocol errors.
  For provider failures, check `Reply::failure` or `request.http_failure` and honor
  `retry_after_ms`. These request methods scrub the credential from diagnostics.
  Standalone decoders need `with_key` for exact matching. Free `http_failure`
  only knows common credential patterns. Treat provider text as untrusted.
* `Reply::usage` keeps provider totals. In the common row, input excludes
  cache reads and writes. Reasoning is a subset of output. Prices are unknown.
* Keep the original rows. On the same provider, API and model, reasoning
  replays from the exact JSON token in `thinkingSignature`. Across models,
  visible thinking becomes text and redacted thinking stays private. Tool
  results pair with normalized call IDs without rewriting the saved history.

## Offline checks

The test target is `//crates/codedive-responses:responses_test`. Synthetic
loopback recordings in `src/fixtures.rt` exercise all three routes without
credentials. The replays compare JSON and streamed rows, tool arguments,
usage and exact reasoning bytes. They also split arguments into 100 deltas,
feed SSE one byte at a time and project the resulting history back to Chat.
