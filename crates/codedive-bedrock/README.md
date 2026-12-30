# Bedrock Converse

`codedive_bedrock` builds a POST and converts a JSON or binary response to
a common assistant `SessionRow`. The crate does no I/O. It uses Rattle,
`codedive_json` and `codedive_message`. The caller supplies the trusted
destination, credentials, UTC signing time and session timestamp.

## Request

Choose `Model::new(id, region)` or `Model::select(config.root(), provider, id)`.
The default API is `amazon-bedrock`. Prime’s catalog also uses that name for
the provider with API `bedrock-converse-stream`. Both API labels are supported
and saved rows retain the selected label. A configured HTTPS base URL may
include a gateway prefix. Only use a destination authorized for the credential.

Pass the active session history to `request(&model, &history, &options, auth)`.
The default target is [ConverseStream](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html).
Set `stream: false` for Converse. Send the returned `method`, `host`, `path`,
`headers` and `body.raw().as_bytes()` unchanged over verified HTTPS. The
transport supplies HTTP framing. Never log headers or forward them on redirects.

* `Auth::SigV4` takes an access ID, secret, optional session token and
  `amz_date` in UTC (YYYYMMDDThhmmssZ). The request signs the content digest,
  region, host, request metadata and session token when present. Model IDs
  are one path segment. A colon becomes `%3A` on the wire and `%253A` in the
  canonical path. Supply decoded query pairs, including repeated keys.
* `Auth::Bearer` sends the supplied Bedrock bearer token. Neither mode looks
  up local profiles or refreshes credentials. Rebuild the request on retry.
* Tools are an array of common definitions with `name`, optional `description`
  and `parameters`. Results join the following user turn. Foreign signatures
  and redacted blocks stay out of the request. Preserve the original session
  rows when switching providers. Replayed signatures require a matching
  provider and model. Only Claude receives reasoning text signatures.
* `Cache::Short` places default checkpoints after system guidance and on
  the final user turn for supported Claude models. `Long` requests one hour.
  Use `Off` to disable them or `force_cache` for a known compatible profile.
  `AWS_BEDROCK_FORCE_CACHE=1` also enables checkpoints on opaque profiles.
  Reasoning defaults to off. For budget-based Claude thinking, set
  `Model::reasoning` and supply the model ceiling in `Model::max_tokens`
  (catalog `maxTokens`). The request adds the thinking budget to the base
  output allowance, then clamps to that ceiling. Adaptive effort does not
  raise the allowance. Active thinking suppresses sampling overrides.

## Response

Create a decoder with `request.decoder(timestamp_ms)` so failures can redact
the supplied credentials. With a standalone `Decoder::new`, pass the same
credentials through `with_auth` before decoding provider diagnostics. Treat
the remaining provider detail as untrusted, potentially sensitive text.
For non-success HTTP statuses call `http_failure` and check `retryable()`.

For a successful JSON response use `decode(bytes)`. For a stream call
`stream()`, feed arbitrary binary chunks to `push`, and call `finish()`
at EOF. `push_into` also preserves deltas from verified frames preceding
a fault in the same read. Continue after `messageStop` to collect usage and
verify the tail. Each [EventStream](https://smithy.io/2.0/aws/amazon-eventstream.html)
frame has a 128 KiB header and 24 MiB payload ceiling. Bad checksums, lengths,
header encodings and partial trailing frames invalidate the reply.

Deltas are for display. **Only consider executing tools when
`reply.can_execute_tools()` is true** and after normal tool validation.
An empty, closed call has input `{}`. An unfinished, malformed, ambiguous
or truncated call carries `{"INVALID_JSON":"<original input>"}`. Never
execute such a call. Return a tool error instead. Cache reads and writes
have separate counters. A missing or zero total falls back to input plus
output. No price is inferred.

## Offline verification

The test target is `//crates/codedive-bedrock:bedrock_test`.
Signing tests use the pinned [AWS v4 test suite](https://github.com/awslabs/aws-c-auth/tree/24bae874ee6964b56f1ccc9aac6cae220f699907/tests/aws-signing-test-suite/v4)
and SDK-derived Bedrock signatures over synthetic data. SHA-256 and HMAC
also have known-answer tests. The 17 frames in `src/fixtures.rt` were
recorded from a synthetic exchange using an independent Ruby Zlib encoder.
Their matching Converse JSON covers text, signed thinking, separately padded
redacted fragments, a tool call and usage. Tests compare both resulting rows,
replay the next request and inject single-bit errors. No AWS account is needed.
