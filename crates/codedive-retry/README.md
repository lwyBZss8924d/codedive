# Codedive retry and failover

This crate coordinates the provider calls for a user prompt. The caller owns credentials, transport,
provider decoding, the screen and the journal. The coordinator never opens a
connection or executes a tool.

## Routes

Pass a resolved models catalog to `Routes::parse(source, primary, model_id)`.
Each provider needs a nonempty `apiKey`, a `baseUrl` and a matching entry in
`models` with the exact `id`. Resolve credential references before calling.
The model can override the provider's `api`, `apiKey` and `baseUrl`. Supply
HTTPS URLs for private traffic. HTTP is also accepted, including service names
such as `http://mock_provider:8080`, and sends data in cleartext. The transport verifies TLS and chooses
the codec from the route. Use `Route::api_key()` only to authenticate that request.

An invalid primary fails immediately. Candidates follow catalog order after
the primary and wrap once, skipping ineligible providers. A repeated provider
keeps its first position and its last JSON value. The first matching model
within the provider wins. Only include providers authorized to see the turn.

## One user prompt

Call `routes.restart()` at each new user prompt. Reuse the mutable routes
across tool rounds to keep a working backup active. Call
`routes.run(history, stop, clock, emit, send)` with an immutable slice of
`SessionRow`, a per-turn `AtomicBool`, and a mutable `RealClock::default()`
or an injected monotonic `Clock`.

* Each call to `send(route, history, stream)` must make one request. Disable
  transport retries. Pass text fragments to `stream.delta`. Return
  `Ok(Some(row))` for a terminal assistant row and `Ok(None)` for premature EOF.
  Map socket resets to `Failure::interrupted`, HTTP errors to `Failure::http`
  with the receipt's Unix time in milliseconds, and decoded error events to
  `Failure::stream`. Use `Failure::terminal` for a refusal or permanent failure.
* Apply `Event::Provider` to the active provider label, `Append` to the current
  assistant draft and `Reset` to clear just that draft. `Retry` gives a one-based
  attempt, maximum retry count and delay in milliseconds. A switch reports zero.
  Tentative output stays visible until the next send, including on cancellation
  and final failure. A completed reply wins a simultaneous stop.
  Success appends just the missing suffix
  or replaces a divergent draft. Journal only the returned `Reply.row` once.
  The row retains usage and tool blocks. Check tool eligibility in the codec.
* Set the stop flag and leave it set for that turn. The coordinator checks STOP
  before dispatch, after transport and at most every 5 ms of requested sleep.
  In-flight I/O requires the transport to check `stream.cancelled()` or abort
  its socket. A cancelled wait returns `Error::Cancelled`.
* `Error::Failed` carries the last provider, request count, HTTP status when
  available, the server's full `retry_after_ms`, a `too_long` flag for context
  compaction and sanitized provider detail. Diagnostics remove configured keys,
  control characters and common credential headers. Keep request headers,
  raw response bodies and the catalog out of logs.

## Policy and tests

Pass a merged JSON settings document to `routes.with_settings(source)`.

| Setting | Default | Effect |
| --- | --- | --- |
| `retry.enabled` | true | Enables retries and switching. |
| `retry.maxRetries` | 3 | Single-provider retry count. |
| `retry.baseDelayMs` | 2000 | Single-provider initial backoff. |
| `retry.provider.maxRetryDelayMs` | 60000 | Largest accepted server floor. Zero disables this cap. The older `retry.maxDelayMs` is accepted. |
| `retry.failover.enabled` | true | Try other eligible providers. |
| `retry.failover.maxRetries` | 3 | Retries per provider with failover. |
| `retry.failover.baseDelayMs` | 1000 | Initial backoff with failover. |
| `retry.failover.maxDelayMs` | 30000 | Ceiling on the failover backoff. |

Backoff doubles. `RealClock` adds up to 20% jitter within the backoff ceiling.
The largest valid server floor always wins over a shorter delay. Decimal seconds,
millisecond headers and IMF-fixdate are supported. Early wakes recheck elapsed
monotonic time. A floor above the configured cap ends this provider's attempts.
Switches are immediate, including after account exhaustion. A 401 gets one
retry per provider outside the ordinary retry count. The transport can refresh
credentials before sending. Each run allows at most nine sends in total,
including auth retries. `with_max_retries(2)` sets two ordinary retries per provider.

Routing 404s, per-minute rate limits and unknown stream failures can recover.
Unsupported tool routing, invalid requests, payment refusals, permission errors,
safety refusals and context overflow end the run immediately.

Run `bazel test //crates/codedive-retry:retry_test` with the Rattle toolchain.
The tests replay rows 54 and 55 with ephemeral TCP peers. Row 54 measures
real waits including ten one-second headers. Row 55 advances a test clock
through the backoff schedule and counts requests at both peers. These tests
cover the coordinator boundary. Full UI parity requires the integrated client.
