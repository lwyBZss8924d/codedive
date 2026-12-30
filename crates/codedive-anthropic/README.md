# Anthropic Messages

`//crates/codedive-anthropic:codedive_anthropic` converts common chat messages to
`POST /v1/messages` and decodes complete JSON or streaming SSE responses. It needs
only the standard library, `codedive_json` and `codedive_message`.

## Using the codec

1. Call `Model::select(config.root(), provider, id)` on a parsed `models.json`.
   The model's `api` overrides its provider's default. Route `anthropic-messages`
   here and hand `Error::UnsupportedApi` back to the provider dispatcher.
   A custom model defaults to text input, no reasoning and 16,384 maximum tokens.
2. Pass `request(&model, &history, &options, credential)` the ordered
   `Message` views from the session. Supply a string or text blocks for
   `options.system` and an array of tools with `name`, `description` and
   `parameters` or a native `input_schema`. For common parameters the codec
   projects the object properties and required keys. Use a native object schema
   to retain additional constraints. Set `options.max_tokens`: without it the
   request allows a third of the model's limit. Claude 4.7 and later omit
   temperature even when thinking is disabled or unset.
3. Send the returned method, path, headers and `body.raw()` through the shared
   transport. Keep headers private. Requests identify the client with
   `User-Agent: codedive/0.1.0`. The codec selects API key or bearer authentication
   and the applicable tool streaming and thinking betas.
   Cache marks are body fields. Short retention marks the last system block,
   last tool and final block of a trailing user turn. `Cache::Off` removes
   those marks.
4. Take `request.decoder(timestamp_ms)`. Call `decode(bytes)` for complete
   JSON. For SSE, create `stream()`,
   call `push(bytes)` for each network chunk and consume the returned deltas
   in order. Call `finish()` at `Delta::Done` or EOF. Use only a successful
   final row for persistence and tool execution.

The codec refuses the token of a personal Claude plan. The provider allows it
[only in its own applications](https://code.claude.com/docs/en/legal-and-compliance).

The stream reader skips event, block and delta types it does not know, as the
[streaming guide](https://platform.claude.com/docs/en/build-with-claude/streaming)
asks. Nothing after `message_stop` changes the answer. Concurrent blocks from
llama.cpp keep their start order even when they close in reverse order.

Tool input must be one complete JSON object. The decoder parses accumulated
argument text strictly. For malformed input the call's only argument is
`INVALID_JSON`, containing the original text. Never run a marked call. Send the
text back in an error result. At a length limit, each streamed call without
argument bytes gets an empty marker string, even when other blocks overlap.
In a complete JSON reply this applies only to the final block.
A completed argumentless call uses `{}`. A streamed
call may omit its initial input. Argument deltas replace a valid initial input.
If no deltas arrive, the decoder emits that input just before the block closes.

For compatibility, the decoder can still recover text from an envelope with
stray backslashes or raw control characters. It marks every tool call in a
recovered body and any call whose start or input delta needed recovery. Later
deltas cannot turn a marked call into an ordinary one.

Both paths return a `SessionRow` holding an assistant message. The session writer
supplies the outer row ID, parent and timestamp. Save the entire message to
retain signed thinking and redacted data for the next turn. Switching models
converts readable foreign thinking to text and excludes opaque provider data
from the outgoing request. The original rows stay intact.

Input, output, cache read and cache creation counts contribute to the total.
Stream counters are cumulative. Missing input or output sets `usageKnown` to
false. Cost fields are numeric placeholders with `costKnown` false until priced.

## Retries and replay

For a failed HTTP response, `http_failure(status, headers, body, now_ms)`
classifies the status and decodes the server delay. `Failure::detail` holds the
provider's own message. Remove the key from it before you show or store it. Use
`Error::retryable()` for stream errors. A retry gets a fresh decoder and the original history. The caller owns
TLS, cancellation, timeouts, retry limits and scheduling.

With the pinned Rattle toolchain, run
`bazel test //crates/codedive-anthropic:anthropic_test` from the repository root.
The tests use a synthetic loopback recording, its complete JSON equivalent and
a test-only Chat Completions projection. They cover one-byte reads, 100 tool
argument fragments, signed replay, format changes and failed attempts without
a live provider or credentials.
