# Prime Envs and Harbor adapter

Run `bun test bench/c02-adapter` with Bun 1.3.14 and Bash. The tests create
synthetic installations and a keyless IPv4 loopback provider. They exercise
the [runner](../c02-runner/README.md) and [scorer](../c02-scorer/score.ts),
including a 48-slot pilot with deliberate failures. No accounts or downloads
are needed. The launcher double refuses execution to check failure handling.
Qualify the Linux sandbox separately on the intended hardware.

## Task custody

This bridge targets the single-step Harbor task format shared by Harbor and
Prime Envs tasksets using `verifiers.v1.tasksets.harbor`. It runs the installed
task's own `tests/test.sh`. Use datasets with a shared workspace and offline,
file-based grading. Only the custodian should handle real inputs. Keep plans,
generated files, workspaces, audit logs and results outside the repository.
The [evaluation protocol](../../docs/EVAL_SPEC_0_2.md) governs eligibility,
independent custody, sign-off, budget approval and launch.

Provide four local roots. The Prime Envs and Harbor installations each supply
`registry.json`, an array of datasets with `name`, `version` and
`tasks: [{name, path, ...}]`. Prime Tasks and the preinstalled Harbor dataset
supply those relative paths and their respective license files. Each selected
directory has `task.toml`, `instruction.md`, optional `environment/` and
`tests/test.sh`. The compiler reads the approved selections, without fetching
from registry URLs or traversing a task's `solution/`. Task trees must be
regular files and directories. Resolve LFS before freezing.

Select tasks that require only the staged working directory to persist from
agent to grader. Multi-step tasks, prior trajectories, separate verifier
environments, collect hooks, custom verifier users and task environment
variables are unsupported. Exclude tasks requiring other framework-specific
prompts, services, network calls, judges, agent-side setup or grading logic.
The custodian must validate these prerequisites and retain the protocol's
source revisions, image build provenance and license decisions independently.

## Compile frozen configs

Use an independently reviewed private JSON [Plan](cohort.ts). Relative
installation and executable paths resolve from the compiler's launch directory.
The following skeleton abbreviates the selections and pins. Supply all IDs
and exact lowercase SHA-256 values from trusted records.

```json
{
  "upstream": "https://provider.example",
  "keyVariable": "PROVIDER_KEY",
  "thinking": "medium",
  "prime": {"version":"0.10.10","path":"release/prime-agent","sha256":"...","bundleSha256":"..."},
  "codedive": {"version":"0.2.0","path":"build/codedive","sha256":"..."},
  "sandbox": {"bwrap":{"path":"tools/bwrap","sha256":"..."},"images":"images"},
  "approvedLicenses": {"MIT":"...","Apache-2.0":"..."},
  "development": [{"taskId":"dev-example","datasetSha256":"..."}],
  "seeds": {"pilot":[11],"held_out":[13,17,19,23,29]},
  "runs": {
    "diagnostic":{"runId":"pilot-01","environmentId":"pilot-host"},
    "primary":{"runId":"primary-01","environmentId":"primary-host"},
    "replay":{"runId":"replay-01","environmentId":"replay-host"}
  },
  "frames": {
    "prime_envs": {
      "name":"prime-set","version":"1","registrySha256":"...",
      "license":{"id":"MIT","path":"LICENSE","sha256":"..."},
      "tasks":[{"taskId":"example-a","stage":"pilot","datasetSha256":"...","evaluatorSha256":"...","imageSha256":"..."}]
    },
    "harbor": {
      "name":"harbor-set","version":"1","registrySha256":"...",
      "license":{"id":"Apache-2.0","path":"LICENSE","sha256":"..."},
      "tasks":[{"taskId":"example-b","stage":"held_out","datasetSha256":"...","evaluatorSha256":"...","imageSha256":"...","workdir":"/app"}]
    }
  }
}
```

For each stratum select six pilot and 67 held-out registry names. Identical
rows coalesce. Conflicting IDs, repeated dataset digests and cross-stage
overlaps fail. ID comparisons ignore ASCII case. Supply the complete development
exclusion list, including optional dataset digests for aliases. The compiler
sorts the tasks and validates distinct run and environment identifiers.
Provision independent environments even when using the same filesystem layout.

File pins hash exact bytes. For independent inventory, [pins.ts](pins.ts)
exports `inspectTask(canonicalTaskDirectory)` including the dataset and evaluator
digests, and `treeDigest(canonicalDirectory, true)` for images and the Prime
bundle. The dataset digest covers the config, instruction bytes and environment.
The evaluator digest covers the full tests tree. Tree hashes include sorted
names, entry types, permission bits and file hashes. Image and bundle links
hash their target strings. Pin exact license bytes in both the approval map
and the frame. Verify license applicability and authenticate pins separately.

```sh
bun bench/c02-runner/cli.ts --policy tariff.json
bun bench/c02-adapter/cohort.ts --plan plan.json --tariff tariff.json \
  --prime-envs "$C02_PRIME_ENVS" --prime-tasks "$C02_PRIME_TASKS" \
  --harbor "$C02_HARBOR" --harbor-tasks "$C02_HARBOR_TASKS" --out "$C02_OUT"
```

Each flag also accepts a `C02_` environment variable with uppercase words
separated by underscores. Use a new output directory. Each of `diagnostic`,
`primary` and `replay` gets a runner config `.json`, a standalone
`.manifest.json` and a private `.lock.json`. The environment ID includes a
digest covering the lock, including input paths and adapter, runner and scorer
code hashes. Freeze these files before launch. The primary and replay share
the same roster and seeds. A change requires a new freeze. Use the runner's
documented CLI for each authorized stage with the exact pilot, approval and
primary bytes and out-of-band digests where required. Compilation starts no run.

## Execution boundary

* Provision a pinned Linux Bubblewrap executable and immutable unpacked
  task images under `images/<imageSha256>/`. Each root filesystem needs
  `/bin/bash`, client and verifier dependencies, `/proc`, `/dev`, `/tmp`,
  `/logs`, `/c02`, an empty `/tests` and an initial working directory
  (`/app` by default, or under `/app`, `/workspace`, `/work` or `/repo`).
  Exclude solutions, private tests, credentials, sockets and mutable caches.
  Supply a dedicated Prime release directory with its real executable, bundled
  runtime and prepared `kernel-venv/bin/python` usable inside the image when
  mounted at `/c02/client`. Use the same compatible Linux Bun and filesystem
  layout at compilation and execution. Independently enforce host resource
  limits, PID containment, egress restrictions and immutable source mounts.
* Only trusted synthetic fixtures may set `"sandbox":"fixture"`. This runs
  local executables and test scripts directly and stages `environment/workspace`
  if present. It requires a keyless `http://127.0.0.1:PORT` mock. Linux
  sandboxes may also use this mock. For HTTPS, inject only the named variable
  into the runner. Keep launch configs under trusted single-writer custody.
* The runner expands the three phase commands in a new working directory.
  The generated argv uses an absolute script path because Bun starts there.
  Setup checks pins and client version and copies the initial workspace.
  The sandbox unshares namespaces, mounts the image read-only and gives
  each phase fresh temporary storage. The runner owns process groups, cleanup
  and deadlines. Its setup and grading limits default to 600 seconds. A shorter
  declared verifier limit also applies. No phase retries a slot.
* The client receives the instruction on stdin. Only the metered run has an
  attempt socket. A loopback listener inside the sandbox forwards OpenAI Chat
  Completions over this socket to the two validated runner relay routes.
  The bridge pairs the seed, pins root reasoning and records streamed or JSON
  text. The upstream must support the selected model, seed, reasoning and
  usage fields. Stock Prime identifies inline children through distinct session
  affinity headers. Only `prime_high` adds `--subagent-effort high`. The same
  Codedive executable serves both arms. Only ON receives `--ultra-swarm` and
  `ULTRA_SWARM_CODE_MODE=1`. Its descendant requests must use
  `CODEDIVE_CHILD_BASE_URL`. Confirm this contract and actual swarm behavior
  on the candidate before admitting it.
* ATIF v1.8 records observed relay events, task and stdout digests, response
  text and embedded child traces. A deterministic `relay_child` step records
  the first dispatch to each child session. With no client session header,
  each explicitly routed child call is recorded separately. The runner retains
  the trajectory digest and counts, then removes the attempt workspace.
  Arrange authorized private archival separately if full traces are required.
* Only grading gets the pinned tests and fresh `/logs/verifier` directory.
  Finite numeric `reward.json` metrics with key `reward` take precedence over
  scalar `reward.txt`. A score of at least one passes. As in the Prime Harbor
  taskset, a fresh reward governs ordinary script exits. Missing or malformed
  output, signals and phase timeouts are errors. The runner additionally
  requires a verified trajectory and a billed root call for a pass.
