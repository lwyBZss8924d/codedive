# Candidate source checks

Pull requests targeting dev or main check out the event's exact head. Updates to dev and main check the pushed commit. The hosted runner has read-only repository access, no persisted Git credentials and no deployment step.

From a clean checkout with Bun 1.3.14 run the same checks.

```sh
bash tools/ci/check.sh "$(git rev-parse HEAD)" "$(git rev-parse origin/dev)"
```

The public-tree check inspects tracked blobs and filenames for common absolute home paths, local runtime material and private key headers. It reports only the category and object ID. It cannot establish that every possible secret or private reference is absent. Review the actual patch before publication.

The workflow runs each scorer suite and `bench/c01-runner/runner.test.ts` when present in the candidate. The runner tests require a C compiler and the [platform development libraries](../../bench/c01-runner/README.md). A later change cannot remove a suite that exists at the comparison base. These tests use synthetic inputs and do not admit performance trials.

`bun tools/ci/bitter-lesson.ts "$(git rev-parse HEAD)"` checks the committed CLI and swarm trees for benchmark identifiers. If the driver exists, declare PLAN, AGENT and REDUCE once each as static `&str` literals in Rattle source. Use raw strings or ordinary strings with JSON-compatible escapes. The combined limit is 1,500 UTF-8 bytes after decoding. Unknown expressions and missing declarations fail the check. Independent reviewers still inspect prompt use, task IDs and domain-specific heuristics under [BL-01 through BL-06](../../SPEC.md#02-follows-the-bitter-lesson).

Match the workflow run, event head, tested commit and actual reviewed patch before a merge. The job cannot attest native compilation, guest behavior, four distinct reviewers, publication or release.
