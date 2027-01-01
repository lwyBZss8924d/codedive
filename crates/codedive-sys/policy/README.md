# Startup and supervision policy

The monitor accepts at most 16,384 payload bytes in either direction. The
four-byte length header is separate. The previous 2 MiB ceiling no longer
applies. Timeout in milliseconds, absolute program and working directory,
argument count, arguments, then environment name/value pairs are UTF-8
fields. Every NUL terminator counts against the limit. The field contract
preserves the previous bytes on refusal. The encoder checks its result
size and rejects out-of-range counts and timeouts.

Service readiness records use a separate LF delimiter and may be empty.
The current-image launcher accepts exact session, profile and development
path names, including `SSL_CERT_FILE` and `SSL_CERT_DIR`, and the proxy
variables in both spellings, for example `HTTPS_PROXY` and `no_proxy`. The selected Azure,
Vertex and Bedrock formats can pass their 13 fixed configuration and credential
names to services only. Persistent workers also pass the fixed noninteractive
defaults from `jobs::program`. These names
do not authorize copying arbitrary variables from the parent. Ordinary commands
still use the complete list their caller supplies. The supervisor passes
clock observations to the policy for cancellation and escalation. The foreign calls, clock readings
and child lifecycle are checked by the system probe.

## Replay the semantic mutations

Use a clean checkout and the Stage-5 toolchain pinned in `MODULE.bazel`.
Supply the directory of fresh standard library contracts, the checked
logic directory, and the ordered `--logic-hashes` and `--logic` arguments
from the core build. Use absolute paths and a fresh output per unit.

```sh
for unit in tls sys json; do
    bash crates/codedive-sys/policy/mutations.sh "$unit" "$stage5" \
        "$contracts" "$checked_logic" "$out/$unit" "${logic_flags[@]}"
done
```

Each unit has a four-column TSV with the function, polarity, original
expression and replacement. A case changes one body and retains the
baseline contracts. The runner requires successful warning-denying dialect
and Stage-5 body compilation, then a refusal on that function's return goal.
It records source, proof, typing, mutant and diagnostic hashes. The foreign
test binaries are linked and run separately.
