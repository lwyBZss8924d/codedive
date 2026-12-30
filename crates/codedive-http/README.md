# HTTP/1.1 and server-sent events

This Rattle library reads a single GET or POST response from a `Read` stream.
`post` writes a fixed-length JSON request to a `Write` stream. It validates header
inputs and the request target before writing. For HTTPS, authenticate with
[codedive-tls](../codedive-tls/README.md) first. Use the configured origin for
the Host field and include the port for a non-default service.

```rust
let mut stream = connector.connect(&origin, limit)?;
codedive_http::post(&mut stream, origin.dns_name(), "/v1/responses", bearer, body)?;
let reply = codedive_http::response::read(&mut stream)?;
if reply.status == 200 {
    reply.events(on_event)?;
} else {
    reply.body(on_error_bytes)?;
}
```

`read` keeps buffered bytes with the final response. It skips informational
responses, rejects protocol switches and accepts an omitted reason phrase.
`header` returns the first match as bytes, preserving non-ASCII values.
`body` consumes [HTTP/1.1 framing](https://www.rfc-editor.org/rfc/rfc9112.html)
and delivers fragments of up to 4096 bytes. It handles fixed lengths, chunk
extensions and trailers, close-delimited responses and bodyless 204 and 304.
Ambiguous framing, truncated lengths and malformed chunks return errors.
Do not reuse the connection. There is no redirect handling or decompression.

`events` requires a 200 response with unencoded UTF-8 `text/event-stream`.
`response::stream` provides those bytes to callers with their own event decoder.
The incremental `Decoder` handles CR, LF, CRLF and split UTF-8. A blank line
commits the event ID. An unfinished event at EOF is discarded. Callers decide
whether a complete provider result was received and whether to retry.

The parser bounds combined response heads and trailers separately at 32 KiB each.
The body limit is 64 MiB with up to 65,536 nonempty chunks and 4 MiB of chunk
size lines, each at most 8 KiB. Each event allows 1 MiB of data.
Run `//crates/codedive-http:sse_stream_test` for the fragmented input and framing tests.
