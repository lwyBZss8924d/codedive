# Build environment

Build the pinned Rattle compiler in a container and resume after an interruption. [ARCHITECTURE.md](ARCHITECTURE.md) has the short form for a machine with 32 GiB of memory.

Rattle comes without a prebuilt compiler. The build starts from Rust and AnTT, compiles the compiler with itself several times, and is right when stage 4 and stage 5 are equal byte for byte.

## You need

- x86-64 Linux with AVX2. An Apple silicon Mac works with an x86-64 container if its Docker runs those with AVX2, for example under Rosetta.
- 10 GiB of memory plus 12 GiB of swap for the slow way below. Upstream asks for 32 GiB.
- 40 GB of free disk on a case-sensitive file system.
- Docker, and the network for the image, for step 1 and for step 3. Step 2 runs without a network.

No account, key or private registry is needed.

## Steps

Run these commands from the checkout root in the same shell. The Docker volume must be writable.

```sh
docker build --platform=linux/amd64 -t codedive-env tools/env
codedive_env_run() {
  docker run --rm --platform=linux/amd64 --init \
    -v "$PWD/tools/env:/env:ro" -v codedive-rattle:/work \
    -e RUSTUP_HOME=/work/.rustup -e CARGO_HOME=/work/.cargo "$@"
}

# 1. Fetch the pinned source and build AnTT.
codedive_env_run codedive-env bash /env/stage0.sh

# 2. Build the compiler, stage 1 to stage 5.
codedive_env_run --network none --memory 9g --memory-swap 21g \
  -e JOBS=5 -e JOB_MEMORY=2 -e SLOTS=5 -e RUN_UNDER=/work/bin/slot.sh codedive-env \
  bash -c 'mkdir -p /work/bin && install -m 755 /env/bootstrap.sh /env/slot.sh /work/bin/ && /work/bin/bootstrap.sh /work/rattle/rattle'

# 3. Run the checks.
codedive_env_run --memory 9200m --memory-swap 16g -e JOBS=4 -e RAM_MB=7000 codedive-env bash /env/ready.sh
```

- `JOBS` is the number of parallel steps in stage 1. Each may take `JOB_MEMORY` GiB. A step that needs more is repeated with fewer jobs.
- `SLOTS` is the number of compilers that run at once from stage 2 on. The file `/work/slots` changes it while a stage runs.
- You can stop step 2 at any time. The next run keeps every finished stage and the finished steps of stage 1. Do not delete files from `build/stage1/bootstrap.work/src`.
- After step 2 you can delete `build/cargo`, `build/stage2` and `build/stage3` in the Rattle folder, about 2 GB. Keep `build/rattle`, `build/stage4` and `build/stage5`: the native build of Codedive compares and links them.

## What to compare

Step 2 ends with "Stages 4 and 5 are equal." and this SHA-256 of the compiler at Rattle commit 3237c1496bb7566637d2bacf51c67d8c984d4e56:

```
f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0  build/rattle
```

Step 3 stops on the first failure. A successful run prints four PASS lines after verifying the artifact digests.

| Check | What it shows |
| --- | --- |
| `compiler` | The checkout and compiler match the pins above. The executable accepts `--help`. |
| `cat` | Bazel proves the libraries, builds `//tests/programs/cat` and gets the same bytes back |
| `stack_test` | `//tests/runner/stack:stack_test` passes |
| `smoke` | Bazel proves, builds and runs the project program. Its complete output is `codedive-smoke bytes=15 checksum=2836017767` followed by one newline. |

Readiness uses `WORK` (default `/work`) for the case-sensitivity probe and Bazel home. It reads the compiler from `RATTLE` (default `$WORK/rattle/rattle`). Use a dedicated `OUT` directory (default `$WORK/ready`). It may contain spaces. Keep it separate from the source and Bazel directories. The script replaces only its named logs, inputs, outputs and manifests. It leaves unrelated files alone.

Check the exit status and verify `sha256sum --check /work/ready/sha256.txt` in the same container layout. The manifest covers the compiler, copied bytes, smoke executable and smoke output. The earlier name `digests.txt` contains the same entries.

After stage 5, `codedive_env_run --network none codedive-env bash /env/test-ready.sh` checks the script's failure paths with substitute Bazel commands. Run step 3 for the proofs.

`cat` and `smoke` both prove the libraries, because one sees them as its own packages and the other as a module. An output folder takes about 7 GB. After step 3 you can delete the one of the Rattle workspace, `/work/bazel-home/.cache/bazel/_bazel_ubuntu` except `cache` and `install`.

## Codedive on top

Use the output folder of the smoke check for Codedive too. Bazel then takes the library proofs from there and proves only Codedive's own crates, which takes minutes:

```sh
cd /work/codedive
HOME=/work/bazel-home bazel --output_base=/work/bazel-home/product test --override_module=rattle=/work/rattle/rattle //...
```

## Measured

Two hosts gave the same compiler and the same smoke program: an Intel i7-8700B with 5 of its CPU threads and a 9 GiB container, and an Apple silicon Mac with an x86-64 container under Rosetta. Stage 1 was split between the two: each took over finished steps of the other one when both had computed the same input. Stages 2 to 5 ran on each host separately. A build of stage 1 on one host alone has not been timed.

| Part, on the i7-8700B | Time | Size |
| --- | --- | --- |
| Stage 1, shared between two hosts | about 5½ h with four restarts | 106 MB |
| Stage 2 | 1 h 18 min | 325 MB |
| Stage 3 | 14 min | 356 MB |
| Stage 4 | 6 min | 379 MB |
| Stage 5 | 5 min | 379 MB |
| Check `cat` with the proofs of the libraries | 25 min | 7 GB with `stack_test` |
| Check `stack_test` | 28 s | |
| Check `smoke` with the same proofs again | 23 min | 7 GB |

The proof of the core library needs the most memory. The whole container reached 8.5 GiB at that point.
