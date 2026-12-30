# Codedive retry and failover

This crate coordinates one assistant turn. The caller owns credentials, transport,
provider decoding, the screen and the journal. The coordinator never opens a
connection or executes a tool.

## Routes

Pass a resolved models catalog to `Routes::parse(source, primary, model_id)`.
Each provider needs a nonempty `apiKey`, a `baseUrl` and a matching entry in
`models` with the exact `id`. Resolve credential references before calling.
The model can override the provider's `api`, `apiKey` and `baseUrl`. Supply
HTTPS URLs or a loopback HTTP fixture. The transport verifies TLS and chooses
the codec from the route. Use `Route::api_key()` only to authenticate that request.

An invalid primary fails immediately. Candidates follow catalog order after
the primary and wrap once, skipping ineligible providers. A repeated provider
keeps its first position and its last JSON value. The first matching model
within the provider wins. Only include providers authorized to see the turn.

## One turn

Call `routes.run(history, stop, clock, emit, send)` with an immutable slice of
`SessionRow`, a per-turn `AtomicBool`, and a mutable `RealClock::default()`
or an injected monotonic `Clock`.

* Each call to `send(route, history, stream)` must make one request. Disable
  transport retries. Pass text fragments to `stream.delta`. Return
  `Ok(Some(row))` for a terminal assistant row and `Ok(None)` for premature EOF.
  Map socket resets to `Failure::interrupted`, HTTP errors to `Failure::http`
  with the receipt's Unix time in milliseconds, and decoded error events to
  `Failure::stream`. Use `Failure::terminal` for a refusal or permanent failure.
* Apply `Event::Provider` to the active provider label, `Append` to the current
  assistant draft and `Reset` to clear just that draft. `Wait` reports milliseconds.
  A restart discards tentative output. Success appends just the missing suffix
  or replaces a divergent draft. Journal only the returned `Reply.row` once.
  The row retains usage and tool blocks. Check tool eligibility in the codec.
* Set the stop flag and leave it set for that turn. The coordinator checks STOP
  before dispatch, after transport and at most every 5 ms of requested sleep.
  In-flight I/O requires the transport to check `stream.cancelled()` or abort
  its socket. A cancelled wait returns `Error::Cancelled`.
* `Error::Failed` carries the last provider, request count, HTTP status when
  available and sanitized provider detail. Diagnostics remove configured keys,
  control characters and common credential headers. Keep request headers,
  raw response bodies and the catalog out of logs.

## Policy and tests

The default is one send plus three retries per provider, with an absolute limit
of eight sends per turn. `with_max_retries(2)` switches after three sends.
The delays are 2, 4 and 8 seconds. Each wait takes the greater of its delay and
the largest valid server floor, capped at 60 seconds. A provider switch has no
base delay and still honors the floor. Decimal seconds, millisecond headers
and IMF-fixdate are supported. Early wakeups recheck elapsed monotonic time.
Quota, billing, refusal and safety errors take precedence over transient status.

Run `bazel test //crates/codedive-retry:retry_test` with the Rattle toolchain.
The tests replay rows 54 and 55 with ephemeral TCP peers. Row 54 measures
real waits including ten one-second headers. Row 55 advances a test clock
through the backoff schedule and counts requests at both peers. These tests
cover the coordinator boundary. Full UI parity requires the integrated client.
