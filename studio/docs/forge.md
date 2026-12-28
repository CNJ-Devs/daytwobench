# Local Forge protocol

Every arm has its own local Git repository and offline Forge. Issue and pull request numbers come from separate counters. A follow-up can make them diverge from the task sequence.

## One task

1. The host verifies a clean `main`, creates the current ticket in the arm's Forge and checks out the task branch from that commit. Later task tickets are withheld until their turns.
2. The agent works in the repository with read-only Git metadata. All workflows have the same local Issue and PR commands.
3. The agent supplies the PR title and body in a draft or in its final message, plus the complete commit message. The supervisor classifies the response without a required end marker. Replace `N` with the current issue number in this example.

```text
PR_TITLE: Handle empty batches
PR_BODY:
Reject an empty batch before mutating the ledger.
Verification: node --test test/*.test.mjs passed.
Closes #N
COMMIT_MESSAGE:
fix: reject empty ledger batches
```

4. The host commits the working tree, then runs each command from `verifyCommands` in a separate offline clone of the same feature head. The host attaches command, exit status, duration and a sanitized output excerpt to the PR. A failed command or a change to tracked files blocks delivery. A matching draft keeps its number.
5. Successful checks and a closing link to the current ticket allow a two-parent merge. The first parent is the previous main tip and the second is the verified head. The host records exactly one `Refs: #N` line in the merge commit, stores a verification receipt, closes the linked tickets and deletes the merged branch. An open PR with failed checks or a missing required closing link stays available for inspection. Dependent tasks stop.
6. The audit checks both collections, mainline order, parents, tree equality, references, checks, host receipts, verification descriptions and closure comments. A closure counts only for a verified merge with a valid host receipt. The denominator covers distinct expected closures per task, including the task ticket. Unrelated open issues remain visible.

## Commands

Inside an arm the host sets `FORGE_CLI` and pins the store. Set `ISSUE_ID` and `BRANCH` from the current ticket and checkout. Set `FOLLOWUP_ID` and `PR_NUMBER` from the create responses before using them. Commands return JSON and exit nonzero on errors.

```sh
node "$FORGE_CLI" issue list --state open
node "$FORGE_CLI" issue view "$ISSUE_ID"
node "$FORGE_CLI" issue create --title "Document the limit" --labels type:improvement,status:triage --body "Add a separate example."
node "$FORGE_CLI" issue update "$FOLLOWUP_ID" --labels type:improvement,status:parked
node "$FORGE_CLI" issue comment "$FOLLOWUP_ID" --body "Requested follow-up."
node "$FORGE_CLI" issue close "$FOLLOWUP_ID" --reason not_planned
node "$FORGE_CLI" issue reopen "$FOLLOWUP_ID" --comment "Revisit next cycle."
node "$FORGE_CLI" issue validate

node "$FORGE_CLI" pr create --head "$BRANCH" --base main --title "Handle empty batches" --body "Tests passed. Closes #$ISSUE_ID. Refs #$FOLLOWUP_ID."
node "$FORGE_CLI" pr list --state open
node "$FORGE_CLI" pr view "$PR_NUMBER"
node "$FORGE_CLI" pr edit "$PR_NUMBER" --body "Verified with node --test test/*.test.mjs. Fixes #$ISSUE_ID. Refs #$FOLLOWUP_ID."
node "$FORGE_CLI" pr comment "$PR_NUMBER" --body "Ready for checks."
node "$FORGE_CLI" pr checks "$PR_NUMBER"
node "$FORGE_CLI" pr validate
```

- Issue verbs also work without the `issue` prefix. Use a positional number or `--id` for issues and `--number` for PRs. States include `open` and `closed`, plus `merged` for PRs. List defaults to `all`.
- Choose exactly one of `type:bug`, `type:feature` or `type:improvement` and one of `status:unconfirmed`, `status:triage`, `status:ready` or `status:parked`. A ready issue needs a body. Closure reasons are `completed` and `not_planned`. Comments use ordered ISO timestamps.
- `Closes #N` and `Fixes #N` in prose close open issues on merge. `Refs #N` links without closing. Code spans and fences are ignored. Use plain text for real links.
- `pr edit` changes unverified open drafts. `pr close N` closes an unmerged PR. `pr merge N` can finalize a checked publication only with a matching host receipt. Agents cannot supply check results or a merge SHA via flags. Normal deliveries merge automatically.

## Evidence and API

Each arm's `forge/state/issues.json` stores both collections with independent counters. The host owns `forge/forge-cli.mjs` and `forge/receipts/` outside the agent's mutable Forge directory. Rework uses a disposable private directory under `/tmp` with its own `rework-pin.json` and copied state.

Use the `url` returned by `./daytwobench up` as `BASE` without its trailing slash. Select an arm and a recorded PR from the run.

```sh
curl -fsS "$BASE/api/runs/$RUN_ID/forge/$ARM_ID"
curl -fsS -H 'Accept: text/plain' "$BASE/api/runs/$RUN_ID/forge/$ARM_ID/pr/$PR_NUMBER/diff"
```

The board returns `issues` with comments and source anchors, `pullRequests` with checks, links, commits and diffstats, and `commits` with Git parents. Diffs compare the recorded base with the verified head, even after later merges. The default diff response is JSON with `prNumber` and `diff`. Draft PRs have no committed diff. Missing runs, arms and diffs return 404.

This is a local collaboration simulation for trusted operators. The host separates published proof from writable working data. Someone who controls the local host and its storage can change both.
