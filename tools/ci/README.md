# Candidate source checks

Pull requests targeting dev or main check out the event's exact head. Updates to dev and main check the pushed commit. The hosted runner has read-only repository access, no persisted Git credentials and no deployment step.

From a clean checkout with Bun 1.3.14 run the same checks.

```sh
bash tools/ci/check.sh "$(git rev-parse HEAD)" "$(git rev-parse origin/dev)"
```

The public-tree check inspects tracked blobs and filenames for common absolute home paths, local runtime material and private key headers. It reports only the category and object ID. It cannot establish that every possible secret or private reference is absent. Review the actual patch before publication.

The workflow runs each scorer suite present in the candidate. A foundation-only revision can precede one or both suites. The log names any absent suite and a later change cannot remove a suite that exists at the comparison base. An assembled revision currently exercises 52 client tests and 23 harness tests. Compare the actual test count and report to the reviewed revision. These tests use synthetic inputs and do not admit performance trials.

Match the workflow run, event head, tested commit and actual reviewed patch before a merge. The job cannot attest native compilation, guest behavior, four distinct reviewers, publication or release.
