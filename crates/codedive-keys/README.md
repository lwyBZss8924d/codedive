# Provider keys

`//crates/codedive-keys:codedive_keys` handles one provider per `Keys` instance.
The owner supplies the user file, helper runner, terminal and HTTP transport.
The library reads no process environment or paths on its own.

## One turn

1. Bind `Keys::new` to the selected provider. Pass that provider's
   `--api-key`, the explicit variable name if any, the environment and an
   optional helper tagged with its original file scope in `Inputs`.
2. Call `resolve` before each request. It tries the CLI literal first,
   then the explicit variable or provider variables in `env_names` order,
   then the private user file and finally the user configuration helper. Empty
   CLI and environment values count as absent. An explicit name replaces
   the provider list. A higher priority value skips file and helper I/O.
3. Stop on any error or `Source::NeedsLogin`. Display `prompt()` and skip
   the request and session row. Only the transport may borrow the value
   from `request_header()`. Add the provider's header scheme there.
4. Start shells and cells with a cleared environment populated from
   `child_env(&inputs)`. Never overlay it onto inherited variables.
   The filter drops credential names and copies containing the active
   key, CLI value or a credential variable's value.
5. Pass complete provider errors, panic diagnostics and session messages
   through `scrub` before truncation, rendering or logging. It replaces
   exact matches with `[REDACTED]`, suppresses a replacement that would
   itself contain the key, and hides diagnostics without an active key.
   Finish each turn's diagnostics before changing keys. Never format
   a raw credential, request header, input event or helper stream.

## Login and logout

Route `/login` to `login()`. Disable terminal echo and history before
reading input. Feed typed or pasted text to `input`, route deletion to
`backspace`, and use explicit `submit` or `cancel`. Render only `prompt()`.
Restore terminal settings on every exit. The prompt never reflects length
or content. Keys must be 1–8192 visible ASCII bytes without spaces.
Rejected edits leave the draft unchanged. Failed saves stay in the prompt
for retry or cancellation.

Route `/logout` to `logout`. It clears the active key and draft immediately,
removes only this provider's entry and blocks all sources on this instance
until a successful login. Report a failed removal and retry it. Other
processes can still see the old file if publication failed. Starting a new
instance reevaluates any independently supplied CLI, environment and config
values. Secret buffers are overwritten on normal drop. This does not
erase caller buffers, allocator copies, JSON parser storage or core dumps.

## User file and helper adapters

Use a dedicated, owner-controlled `keys.json` of at most 1 MiB.
For example, a user can configure a helper using this entry.

```json
{"openai":{"type":"api_key","key":"!read-provider-key openai"}}
```

The codec sorts providers, escapes JSON strings and rejects duplicate
members, unknown fields, invalid keys and unrelated credential types.
A leading `!` in a user file's `api_key` entry selects a helper.
Login saves leading `!` as type `literal`. CLI, environment and helper
results are always data. Use a dedicated store to avoid mixing account
metadata with these entries.

Implement `KeyStore` over the system adapter. Serialize the full read,
modify and publish transaction. Resolve only the user's own regular file
in a private directory, refuse links, check ownership and permissions on
the open descriptor before reading, and bound the read. Report permission
bits including special bits. Stage an empty exclusive sibling with mode
0600 and return the actual permission bits. Only exact 0600 passes either
check. Write and sync that same descriptor, atomically rename and sync the
directory. Discard only the adapter's own staging file on failure.

Preserve file origin before merging settings. A project entry never
authorizes a command. Implement `Helper` with a trusted user working
directory, a clean environment, a timeout and bounded private output.
Run the text after `!` once per selected lookup. Return captured stdout
only on success. Empty or failed output requires login. Never persist
the result or interpret it as a second command.

## Checks

```sh
bazel build //crates/codedive-keys:key_policy
bazel test //crates/codedive-keys:keys_test
```

The AnTT contracts on the executable policy cover precedence, logout,
missing candidates, command origin, authorized sinks and exact mode.
Unit tests exercise the codec, input state, simulated request and adapter
failures. The host owns actual filesystem guarantees, terminal control,
process isolation and integration with provider accounts.
