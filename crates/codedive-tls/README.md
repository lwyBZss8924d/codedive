# HTTPS transport

Pass the configured ASCII DNS name to `Origin::new` and resolve its socket address separately.
`SystemConnector::new(address).connect(&origin, limit)` and the `Connector::connect_https`
trait method accept TLS 1.2 and 1.3. Use `connect_tls13` for a 1.3-only policy.
The connector offers HTTP/1.1, accepts peers that omit ALPN and rejects other selections.
The returned `Stream` implements `Read` and `Write`. See [HTTP streaming](../codedive-http/README.md).

The DNS name supplies both SNI and the expected certificate identity. We require peer
verification, a valid chain and a DNS SAN match before returning the stream. OpenSSL gets
`SSL_set1_host` with `NO_PARTIAL_WILDCARDS | ALWAYS_CHECK_SUBJECT`. The verification callback
also [checks the leaf](https://docs.openssl.org/3.0/man3/X509_check_host/) with subject fallback
disabled. A matching common name cannot rescue a wrong or missing SAN. A mismatch reports
`WrongService` even with an unknown issuer. Other certificate validation failures report
`UntrustedCertificate`. There is no early request data, plaintext retry or automatic redirect.

## Trust and deadlines

The first call to `Context::system()` caches the result in a process-wide `OnceLock`.
It loads the OpenSSL system paths and adds PEM certificates from a nonempty
`NODE_EXTRA_CA_CERTS`. A missing file or invalid certificate emits a warning and leaves
system roots and certificates already added in place. Restart to reload trust.
`Context::with_extra_ca(path)` builds an isolated context for a different file.

The same elapsed-time budget covers context acquisition, TCP connect, handshake and all
stream I/O. Root loading is synchronous. The connector checks the remaining budget before
dialing. Nonblocking operations wait on the direction OpenSSL requests and retain the
original slice across retries. After a timeout or fatal I/O failure, discard the stream.

## Hosted boundary and tests

The hosted target links OpenSSL 3 with `-lssl -lcrypto` and uses POSIX `poll`.
These calls and the test server are confined to this crate. The target is unproved.
OpenSSL owns the cryptographic operations, trust store and certificate checks.
The BIO reader releases each PEM certificate after the store takes its reference.
A context is immutable after publication and may be shared across threads. Each stream
owns one SSL handle and one socket. OpenSSL borrows the descriptor. Drop attempts
nonblocking shutdown on healthy streams and frees the handle before the socket closes.
The polling adapter uses the native descriptor count width for Linux and macOS.

`//crates/codedive-tls:handshake_test` generates ephemeral keys in memory, writes only
public CA certificates to a fresh directory and checks a loopback peer's HTTP bytes.
It covers both TLS versions with and without ALPN and measures 50 warm context lookups
with SSL allocation and release. The missing-file and malformed PEM warnings are expected.

For the process cache check, run the TLS test suite first with default trust and
then in a new process. The test writes the two PEM files before the first cached
lookup and removes its fixture directory. With a Stage-5 plain harness and test
list, point `RATTLE_ROOT` to the compiler checkout and run the following in the
build directory. For the external dialect check, substitute the TLS test binary
for the final command.

```sh
root=$(mktemp -d)
CODEDIVE_TLS_TEST_DIR="$root/certs" \
SSL_CERT_FILE="$root/certs/system.pem" \
NODE_EXTRA_CA_CERTS="$root/certs/extra.pem" \
  bash "$RATTLE_ROOT/bazel/run_tests.sh" ./tls-test ./tls-test tls.list
rmdir "$root"
```
