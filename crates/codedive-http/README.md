# HTTP/1.1 and server-sent events

`endpoint::Endpoint::parse` splits an `https://` or `http://` base address into
its parts and `target` adds a resource to its path. The library resolves no name.

`proxy::Proxy::select` reads the usual proxy variables for an endpoint. `None` means a direct
connection and an address it cannot use is an error. `tunnel` is the `CONNECT` request for an
`https://` endpoint, and `proxy::opened` checks the answer before the TLS handshake. `forward`
changes the head of an unencrypted request for the proxy. The order of the variables and the
rules of `NO_PROXY` are those of Prime Agent with three exceptions. Loopback is always direct,
`*` covers IP addresses too, and `REQUEST_METHOD` does not switch the variables off.

This Rattle library reads a single GET or POST response from a `Read` stream.
`post` validates headers and the request target, then buffers the headers
and JSON body for one `write_all` call. For HTTPS, authenticate with
[codedive-tls](../codedive-tls/README.md) first. Use the configured origin for
the Host field. A bare IPv6 address gets brackets automatically. Include
the port for a non-default service, for example `[::1]:8443`.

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
responses and accepts an omitted reason phrase. An `Upgrade: h2` offer on
a normal reply is advisory. The parser rejects a 101 protocol switch.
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
The body limit is 64 MiB with 4 MiB of chunk size lines, each at most 8 KiB.
There is no separate chunk count limit. Each event allows 16 MiB of data
because the final event can repeat the whole answer.
Run `//crates/codedive-http:sse_stream_test` for the fragmented input and framing tests.
