# HTTPS transport

Pass the configured ASCII DNS name or bare IP address to `Origin::new`.
Resolve the socket address separately. Omit ports, IPv6 brackets and zone IDs
from the certificate identity.

For offline TLS, use `Origin::new(name)?.offline()` and supply a loopback
socket address. The connector rejects a non-loopback route before opening a
socket. The route never replaces the configured certificate name. Callers
still own address selection and must avoid external DNS in offline mode.
The [policy library](policy/src/lib.rt) proves the DNS scan, admission for
IPv4 127/8 and IPv6 ::1, and the DNS versus IP choice for SNI.

`SystemConnector::new(address).connect(&origin, limit)` and the `Connector::connect_https`
trait method accept TLS 1.2 and 1.3. Use `connect_tls13` for a 1.3-only policy.
`Context::secure(socket, &origin, limit)` does the handshake over a socket that is already
open, such as a tunnel through a proxy.
The connector offers HTTP/1.1, accepts peers that omit ALPN and rejects other selections.
The returned `Stream` implements `Read` and `Write`. See [HTTP streaming](../codedive-http/README.md).

All peers must present a valid chain and a matching subject alternative name (SAN).
For DNS origins the configured name supplies both SNI and the DNS identity. OpenSSL gets
`SSL_set1_host` with `NO_PARTIAL_WILDCARDS | ALWAYS_CHECK_SUBJECT`. The verification callback
also [checks the leaf](https://docs.openssl.org/3.0/man3/X509_check_host/) with subject fallback
disabled. A matching common name cannot rescue a wrong or missing SAN.
For IPv4 and IPv6 literals we set
[`X509_VERIFY_PARAM_set1_ip_asc`](https://docs.openssl.org/3.0/man3/X509_VERIFY_PARAM_set_flags/)
on the connection's verification parameters and check the IP SAN. We omit
[SNI for IP literals](https://www.rfc-editor.org/rfc/rfc6066.html#section-3).
A mismatch reports
`WrongService` even with an unknown issuer. Other certificate validation failures report
`UntrustedCertificate`. There is no early request data, plaintext retry or automatic redirect.

## Trust and deadlines

The first call to `Context::system()` caches the result in a process-wide `OnceLock`.
It loads the OpenSSL system paths and adds PEM certificates from a nonempty
`NODE_EXTRA_CA_CERTS`. A missing file or invalid certificate emits a warning and leaves
system roots and certificates already added in place. Restart to reload trust.
`Context::with_extra_ca(path)` builds an isolated context for a different file.

The same elapsed-time budget covers context acquisition, TCP connect, handshake and all
stream I/O. `with_idle_limit` replaces it by a limit for each wait, for answers of unknown
length. Shut `socket()` down from another thread to cancel a wait. Root loading is synchronous. The connector checks the remaining budget before
dialing. TCP_NODELAY keeps a small request from waiting for a handshake acknowledgement.
Nonblocking operations retain the original slice across retries. A signal interrupting
`poll` restarts the wait with the remaining time. Discard the stream after a timeout
or fatal I/O failure.

## Hosted boundary and tests

The hosted target loads OpenSSL 3 (`libssl.so.3`) with `dlopen` at the first connection, so a
program without HTTPS neither needs it nor spends start time on it. A missing library reports
`Unsupported`. Only the test server links `-lssl -lcrypto`. The crate also uses POSIX `poll`.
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

The tests use `pthread_kill` to send four window resize signals 20 ms apart
to the waiting thread during a silent handshake and a long SSE reply. To
exercise EINTR on Linux, install a native SIGWINCH handler without SA_RESTART
in the test harness. The default disposition ignores SIGWINCH. The handler
must stay outside Rattle because its runtime forbids callbacks from a signal handler.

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
