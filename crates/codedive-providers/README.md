# Nine provider formats

Use the exact catalog API string with `Model::new`. Set the resolved
`reasoning` and `tools` flags before routing a request. Unknown names,
unsupported capabilities and non-streaming Codex requests fail locally.
The API, provider and model jointly identify a replay destination.

`Model::decode` converts complete JSON to a common assistant session row.
Keep the row unchanged. Pass its message between the user message and tool
results in `Model::follow_up`. Only a complete tool turn passing
`complete_calls` can proceed to separate tool authorization. A malformed
argument string survives in `INVALID_JSON` with its whitespace intact.
Do not log headers or pass credentials to an untrusted destination.

Gemini and Vertex calls without IDs get the decode timestamp and a
process-local sequence number. During replay, a completed ID may recur in
older rows or after a process restart. Formats with wire IDs assign a fresh
ID to that call and its result together. Google parts pair by name and turn.
Overlapping calls with the same ID, missing results and orphan results fail
locally. Replay leaves the saved rows unchanged.

* Anthropic Messages delegates to the existing converter.
* Chat Completions accepts system guidance, text and image input, function
  schemas, results, an output limit and reasoning effort. `chat::request`
  returns the POST path, headers and JSON body. For streaming, call
  `chat::Stream::default`, push byte chunks and finish after the SSE
  terminator. The converter expects one choice, indexed parallel tool calls
  and a final stop reason. The transport owns byte limits and timeouts.
  Missing usage is marked unknown. Pricing belongs to the model catalog.
* The `Siblings` adapter owns Responses, Azure, Codex, Gemini, Vertex,
  Mistral and Bedrock. `Recorded` implements the offline subset for final
  JSON and text/tool continuations. It emits no authentication headers.
  Vertex uses a fixture project. Bedrock replays the Converse JSON equivalent
  of a stream. Replace this adapter with the corresponding full codecs for
  deployment credentials, service endpoints, event streams and signing.

## Live exchanges

The program uses `live` for every format except chat completions. `Codec::select`
reads the provider and the model from models.json. `Codec::request` converts a
chat envelope and the session rows after it into one POST with its headers.
`Codec::reader` decodes the bytes of the answer and ends with a `Turn`, in the
words of chat completions, plus the members of the session message. The caller
owns the connection and its limits. `variables` names the environment variables
that the formats of a provider read, so a service gets no others.

## Reproduction

Run the following targets through the repository Bazel helper.

    bazel test //crates/codedive-providers:providers_test
    bazel run //crates/codedive-providers:providers_probe

`src/fixtures.rt` holds synthetic recordings based on the Prime v0.10.10
registry and provider schemas. Related endpoints share their underlying
envelope. The probe checks all nine saved rows, text, thinking, structured
arguments and counters, then all 81 source/destination pairs. It checks
tool-result linkage, same-identity signatures and foreign signature removal.
The tests also cover bytewise SSE, truncated streams and invalid calls.

The total policy proves the nine enum routes, capability admission and
replay classification. The string table and JSON conversion are covered by
executable checks. Negative controls change each route to a different wire
family, permit non-streaming Codex, bypass either model capability, drop
each identity comparison or invert the redaction branch. Each must fail
its original theorem. No hosted service is involved.
