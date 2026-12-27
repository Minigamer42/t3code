# Git, diffs and pull requests

## Connect an account

Install Git and sign in on the machine running your agents. Enable the host in **Settings → Source control & issues** and choose **Rescan**. Git clone, fetch and push need their own SSH or HTTPS credentials.

| Host            | Sign in                                                                                                                                                          |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub          | [`gh`](https://cli.github.com/) 2.81.0+ → `gh auth login`, a saved token or `GH_TOKEN`. For Enterprise use `--hostname` or `GH_ENTERPRISE_TOKEN` and `GH_HOST`.  |
| GitLab          | [`glab auth login`](https://gitlab.com/gitlab-org/cli)                                                                                                           |
| Forgejo / Gitea | `fj --host https://your-server auth add-token` or `gt auth login --host https://your-server` (gt 2.0+, including subpaths). Use full URLs with multiple servers. |
| Bitbucket       | [Cloud token](#bitbucket-tokens) or [Data Center](#bitbucket-data-center)                                                                                        |
| Azure DevOps    | `az extension add --name azure-devops` then `az login`                                                                                                           |
| GitCafe         | Saved token, `CAFE_TOKEN` and `CAFE_HOST`, or `cafe auth login --host https://git.cafe/api`                                                                      |
| Cursor Origin   | `origin auth login` then `origin auth setup-git` if push prompts                                                                                                 |
| TanStack Source | Saved token, `SRC_TOKEN` or `src auth login --web`                                                                                                               |

### Several GitHub accounts

Update all clients first. On web or desktop select a `gh` account per owner in **Source control & issues → GitHub** or per repository in project **Source control**. Saved tokens and `GH_TOKEN` override these choices. Otherwise T3 tries repository, owner, host, then active `gh` login.

Restart agent sessions after switching and verify the account before writing. Explicit provider credentials, external OpenCode, Grok Build, Copilot and Enterprise Server can use different logins. See [Copilot](./providers-copilot.md).

### Bitbucket tokens

In **Source control & issues → Bitbucket Cloud**, prefer a repository, project or workspace access token. Grant repository and PR read/write, pipeline read for logs or write for reruns. Publishing requires a workspace token with `repository:admin`.

For account-wide access, clear **Access token** first and use your Atlassian email and **Create an API token**. Review the preselected permissions and expiry. Server equivalents are `T3CODE_BITBUCKET_ACCESS_TOKEN` or `T3CODE_BITBUCKET_EMAIL` and `T3CODE_BITBUCKET_API_TOKEN`.

### Bitbucket Data Center

For version 8+, save the server's web URL including any subpath and a repository-write token from **Manage account → HTTP access tokens**. Use `PROJECT/repository` or `~user/repository`. Creating repositories needs project admin access.

## Show Git actions

On web and desktop enable **Settings → Appearance → Thread details → Git actions**. Canceling a push leaves completed commits and any accepted push in place.

After rebasing a published branch, use **Push** and confirm **Force push with lease**. The push stops if the upstream changed since T3 Code last fetched it.

## Start, clone, or publish a project

Choose **Add Project** to select a host or paste a Git URL. **New project** initializes a repository under `~/.t3/projects`. For a local repo without a remote, **Git actions → Publish Repository** adds `origin` and pushes your commits.

## Review turn changes

On web or desktop open **Diff** in the right panel. In the source picker choose **Latest turn** or **Turn** and a number. Select lines and leave comments, then send the collected feedback from the composer. These comments go to the agent.

- **Uncommitted** shows working changes. **Changes** compares against the base branch. **Commits** lists up to 100 recent local commits. Use the repository picker for [multi-repo projects](./multi-repo-projects.md).
- Search loaded files with `Cmd/Ctrl+F`. Change layout, colors or whitespace handling in **Settings → Diffs & pull requests**.
- Open workspace files from the diff or chat. Edits save automatically and require `filesystem:write` remotely. Outside files are read-only. Use **Open in panel** to keep a file beside chat.

## Create, review, and merge pull requests

Use **Git actions** to commit, push and open a PR. In **Pull requests**, draft comments stay local until submitted. **Load new commits** before submitting or merging if the branch changed. On mobile choose **Work on PR** to start a thread using the project’s workspace preference. Choose a new worktree to check out the PR separately.

Descriptions use the published source and target branches, so push your commits before regenerating a description.

For stacked branches, T3 Code looks for the nearest published ancestor branch with an open
review. It targets that branch and generates the title and description from only the changes
above it. An explicitly configured target takes priority. If equally close branches have open
reviews, choose the target with
`git config branch.<your-branch>.gh-merge-base <parent-branch>`.
Existing reviews keep their target and description.

On GitLab, merge the parent review first and delete its source branch as part of that merge.
GitLab then retargets the child review to the parent's target, such as `development`, so each
review can merge separately. Deleting the parent branch after merging does not trigger this
automatic retargeting.

**Push** and **Create MR/PR** group pending changes into logical commits before publishing. If there
are no pending changes, they publish the existing commits.

Use **Commit** to immediately group pending changes into logical commits with autogenerated messages. The options button beside **Commit** opens the commit dialog, which defaults
to **Logical commits**, splitting the selected files by responsibility and dependency. The planner
also reads the last 50 commits in the current branch or stack layer and can create `fixup!` commits
when a supplied commit introduced the specific behavior being corrected. If no suitable target is
in that window, it appends an ordinary new commit. Fixups are ready for a later autosquash rebase;
committing does not rebase the branch. Choose
**Single commit** to enter a message or create one commit. Both commit modes offer **Commit on new branch**, using your project’s
branch-naming rules. Use **Rewrite commits** to rebuild existing branch history; on web
and desktop it also offers regenerating selected commit messages without changing code.

Agent Git actions create one commit at a time, with generated or supplied messages. Agents can
group changes themselves, generate branch names, and create PRs/MRs. Automated logical commit
planning, commit rewriting, and PR/MR description regeneration are available through the app UI.

Logical commits run the repository's pre-commit check once for the complete selection. A failed
check stops the action. If the check changes staged content, review its edits and retry. The
generated commits are created with hooks disabled, so other commit hooks do not run for them.
Git versions older than 2.36 keep running hooks for each commit.

Use the options button beside a generated action to add context for that invocation. It applies
alongside your repository instructions. Plain pushes have no generation options; pushes that
commit pending changes do.

Splitting and rebuilding commits use the model and writing style from **Settings → Source Control**,
including project overrides. The model receives the diff and returns commit groups, their order, and
messages. T3 stages and commits those changes directly in your checkout, verifies the final tree,
and keeps a backup ref. The model does not run Git commands or edit files. Optional instructions in
`.t3code/commit-message.md` are included when present; **Grouping instructions** lets you guide the
split. Existing diff hunks are the smallest split units; new, renamed, and binary files stay whole.
Normal Git commit hooks still run.

Uncommitted changes can also be split on detached HEAD during a paused interactive rebase.
The rebase stays paused; review the new commits, then continue the rebase yourself.
Existing branch history requires a clean feature branch; leave the base branch blank to use the
repository default. Choose the first and last commits to regroup an inclusive range, such as the
last five commits. The default includes the whole branch. Earlier commits stay unchanged; later
commits keep their contents and messages but receive new IDs. If a later commit is a merge or
signed, extend the selected range through it.
Setup dialogs close when an action starts. Follow its running state in the Git sidebar or mobile
Git panel; commit splitting can be cancelled there. A notification shows the result when it
finishes. Nothing is pushed.

On the default branch or detached HEAD, **Create feature branch** appears first. **Commit**,
**Push**, and **Create MR/PR** create a feature branch before changing or publishing commits.
**Create a feature branch on the main ref** in the project’s Source control settings controls whether
Commit and Push create a branch first. It defaults off; saved project choices are preserved. Creating
an MR/PR still uses a feature branch.
Commit options still let you commit directly, including during a paused interactive rebase.

Use **Push** to group pending changes into logical commits and push the branch.
**Create MR/PR** commits pending changes, pushes, and creates the request from that updated state.
With a clean worktree, both actions skip committing.

After rebasing a published branch, use **Push** (or **Commit & push** with pending changes) and
confirm **Force push with lease**. The push
stops if the upstream changed since T3 Code last fetched it.

### Include project files in a PR or MR description

Set `hooks.changeRequestContext` in `.t3code/vcs.json` to compute extra context whenever T3 Code
creates or regenerates a description. The command runs in the current checkout on the connected
environment. It receives `T3_HEAD_BRANCH` and `T3_BASE_BRANCH` and must print a JSON array of
checkout-relative file paths to stdout. Use stderr for diagnostic output. Like the push hook, it
accepts a shell command string or an argv array for a command and its arguments.

For example, to include a branch-specific SQL file, including a gitignored one:

```json
{
  "hooks": {
    "changeRequestContext": [
      "node",
      "-e",
      "const branch = process.env.T3_HEAD_BRANCH.replace(/[^A-Za-z0-9._-]/g, '_'); console.log(JSON.stringify(['daten/sql/' + branch + '.sql']));"
    ]
  }
}
```

T3 Code supplies the files' full contents to the writer. Use `.t3code/change-request.md` to say
how to include them, such as copying the SQL into the template's SQL section. A missing file is
marked as missing; returning `[]` supplies no extra context. Paths are literal, so any discovery or
conditional selection belongs in the script.

The command has 30 seconds and can select at most 16 UTF-8 text files totaling 128 KB. Selected
paths must be checkout-relative; symlinks may point to shared files or directories outside the
checkout. Script errors, invalid output, unreadable files, and oversized context stop generation
instead of silently dropping content. Selected files are read from the current checkout, even when
regenerating a description for another branch. The configured command must be available on the environment; this example requires Node.js on PATH. An external
script is also possible, for example `["python3", ".t3code/mr-context.py"]`.

### GitLab MR creation rules

Configure `mergeRequestCreation` in `.t3code/vcs.json` to apply labels and GitLab quick actions
without asking the AI writer to generate them:

```json
{
  "mergeRequestCreation": {
    "always": {
      "labels": ["priority::normal"],
      "commands": ["/assign @maintainer", "/request_review @review-bot"]
    },
    "feature": { "labels": ["dev::Feature"] },
    "bugfix": { "labels": ["dev::Bug"] },
    "copyIssueMetadata": true,
    "closeIssueFromBranch": true
  }
}
```

`always` runs for every new MR. A range containing any `feat:` commit also runs `feature`;
a nonempty range containing only `fix:` commits runs `bugfix`. Scopes and breaking-change markers
are supported, such as `feat(api)!:`. Other ranges receive only the always rules. Merge commits are
ignored. Each stacked MR is classified from its own commits above its target branch.

`commands` contains single-line GitLab quick actions, not shell commands. For branches such as
`codex/issue-123`, `copyIssueMetadata` adds `/copy_metadata #123` and `closeIssueFromBranch` adds
`Fixes #123`. Issue metadata is copied before configured commands and labels are applied.

These rules run only when T3 creates a new MR. They are not replayed for existing MRs, pushes,
or regenerated descriptions. When configured, T3 removes quick actions from AI-generated descriptions
and appends the configured creation actions itself; literal examples in fenced code are preserved.
The rules are GitLab-specific and are ignored by other source-control hosts.
Set `mergeRequestCreation` to `{}` to suppress all creation actions while still excluding AI-generated commands.

### Run Git actions from an agent

Agents in a full-access thread outside plan mode can use the same workflows as the sidebar.
`t3_git_status` inspects the calling thread’s checkout and stack. `t3_git_action` can commit,
push, create a feature branch, or publish a PR/MR; its optional `instructions` add context.
Push does not create missing reviews. Use `commit_push_pr` to commit, push, and create them.
Agents can also regenerate review text, maintain stacks, and rewrite the current layer’s commits.
Actions show their running state in the sidebar, including logical commit and stack progress.

- Enable **Settings → Source control & issues → Review guides**, then **Guide → Write guide** for a Claude or Codex walkthrough. Use **Rewrite guide** after pushes.
- To route PRs through another machine signed into the same account, enable **Settings → Environments → Pull request sharing** (**Pull request routing** on mobile) on both. Grant **Read and act** only to machines you control.

## Linked pull requests and watching

Manage PRs in **Linked items**. Ask the parent agent to watch a PR or toggle the eye in thread details. Required checks passing, failures, approval requests, reviews, comments, conflicts and merge or closure can wake the agent. Toggle off to stop watching without stopping the thread.

Watching also ends on merge, close, Stop, settlement, archive, ten consecutive comment-only wakes or eight consecutive read failures. Unsupported hosts can save links without tracking status.

## Background CI

Create `.t3code/ci.json` to track CI after pushes made through T3, including MCP and stack
publication, and local Git pushes from your IDE or terminal while T3 is running. GitHub Actions and GitLab are supported, including pushes to `main` without a pull request. Tracking runs on the connected server, persists across
restarts, and leaves checkout actions available. The CI entry shows the pushed revision, job status
and recovery outcome; selecting it returns to the originating thread without switching branches.
Local pushes are detected from Git’s remote-tracking reflogs within about 20 seconds; fetches do not
start tracking. T3 scans configured projects and their thread worktrees. If exactly one thread matches
the pushed branch, the activity links to it; ambiguous pushes are tracked without automatic thread
repair. External pushes start CI tracking and recovery; local `afterPush` hooks still run only for T3
push actions. Pushes made before the server starts are not discovered retrospectively.

Use **Refresh CI** to recheck visible pipelines after retrying jobs. Failed or cancelled
entries resume tracking if the pipeline is running again; recovery allowances are preserved.
If no pipeline appears within two minutes of a push, tracking ends with **No pipeline found**,
without starting an automatic repair turn. This also covers pushes excluded by CI rules or path
filters. Use **Refresh CI** if a pipeline appears later. Pipelines that have already started are
tracked until they finish, regardless of how long they run.
T3 also checks whether CI is expected. GitLab uses a read-only pipeline simulation for branch
pushes; merge request contexts remain unknown. GitHub inspects workflow triggers at the pushed
revision, including exact branch exclusions and workflows that only run manually. Confirmed
exclusions finish immediately with their reason. Complex filters, unavailable configuration, or
insufficient permissions remain unknown and use the discovery window; no jobs are started by
these checks.

Successful activities disappear automatically. A newer push to the same repository and branch
replaces the previous revision's entry, including failed or cancelled CI. Older entries stay hidden
after restarts. Failed, cancelled, and skipped activities can also be dismissed manually; dismissal
applies across connected clients and persists across restarts. Running activities cannot be dismissed.

An empty `{}` enables tracking only. Add project-owned recovery predicates for known transient
failures:

```json
{
  "recovery": {
    "test-timeout": {
      "jobs": ["test:unit"],
      "match": ["python3", ".t3code/ci-recovery.py", "timeout"],
      "action": { "type": "retry-job" },
      "maxAttempts": 1
    },
    "database-reset": {
      "jobs": ["test:integration"],
      "match": ["python3", ".t3code/ci-recovery.py", "database"],
      "action": { "type": "play-job", "name": "reset:stack" },
      "maxAttempts": 1
    }
  }
}
```

`jobs` matches exact failed job names. Predicate commands receive JSON on stdin with `version: 1`,
`activity`, `pipeline`, `job`, and `tracePath`. The trace is a temporary file available for the
command's lifetime. Exit 0 permits recovery, exit 1 declines it, and any other exit reports a
classification error. Commands run from the directory containing `.t3code`, using argv directly.
Project scripts decide what a failure means; T3 has no project-specific failure classifications.

GitHub job names include their workflow name, such as `CI / build`. GitHub supports `retry-job`
recovery; `play-job` is available only on GitLab. GitHub tracks all workflows reported for the
pushed revision, so one successful workflow cannot hide another workflow's failure.

Ask the agent to watch a specific GitHub Actions run or job URL for a one-time completion
notification. This also works without a PR and uses the connected server's GitHub credentials.
The watch follows that workflow attempt or exact job, survives restarts, and ends on completion.
Stopping, settling or archiving the thread cancels its watches; the agent can also cancel one
individually. Watching CI does not require connecting GitHub to the agent provider's account.

The rule key identifies its persisted allowance for a pushed revision. T3 rechecks the remote head
and job before a recovery attempt and records the allowance before sending the request. A lost
response does not grant another attempt. The existing `afterPush` hooks finish before discovery;
CI monitoring does not hold the checkout's Git-action lock. Recovery does not create review requests.

To return unresolved failures to the agent, add:

```json
{
  "onUnresolvedFailure": {
    "action": "resume-originating-thread",
    "instructions": "Diagnose the failed job, fix supported source defects, verify and publish through T3. Report unsupported infrastructure failures without speculative source changes."
  }
}
```

This queues a turn in the originating thread even when its checkout is dirty or has changed. The
agent checks whether the published failure is still current, preserves unrelated work, and follows
the project's coordination policy to obtain checkout access. If it cannot safely proceed, it asks
a concrete question so the blocked work remains visible. The notification does not reserve a shared
checkout or authorize resetting another agent's work. Without this setting, unresolved failures
remain visible for manual investigation.

## Maintaining a local branch stack

Local Git actions use the checkout and cached tracking refs without fetching or waiting for MR
lookups. MR links load separately from the stack controls. Publishing, pulling, and explicitly
including the latest base contact the remote when needed.

The Git sidebar shows a suggested stack before tracking is enabled. **Update stack** starts tracking
it automatically; opening the view does not. Saving changes in **Edit layers** also starts tracking.
**Untrack** appears only while the stack is tracked.

Use **Edit layers** in the Git sidebar to give T3 an ordered list of existing branches,
from the oldest layer to the newest, and their base branch. T3 can suggest the order from local
branch ancestry, recorded parent relationships, or `glab` stack metadata. Adoption preserves branches and commits; afterward,
use T3 rather than another stack manager to maintain that stack.

In **Edit layers**, use **Add bottom branch** to insert an existing branch between the base and
first layer. Saving rebases the existing stack onto that branch, restores your selected layer,
and leaves remote branches unchanged. If a rebase stops, use **Continue** or **Abort** in the sidebar.
Commit or stash working changes before saving an insertion that requires rebasing.

Other hierarchy edits preserve commits and require branches to already follow the selected ancestry. A later branch can absorb separately tracked lower stacks when every layer of each lower stack is included in order; no untracking is needed. To divide the current branch into smaller layers, choose **Split at commit boundaries** in **Edit layers** and mark where each lower layer ends. Saving creates branches at those commits, with names generated from each layer’s committed changes and your repository naming policy. The current branch keeps the upper portion; existing commits and branch tips stay unchanged. Nothing is pushed.
When the top layer has uncommitted changes, **Create feature branch** creates and switches to a new
branch at that layer’s tip and appends it to the stack. The changes stay uncommitted, including their
staging state. This also works for a suggested stack and starts tracking it automatically.

Click a branch in the stack to switch the checkout and thread to it. Switching requires a clean
checkout and a target branch that is not checked out in another worktree.

Commit and its dialog commit only to the current layer. **Push** publishes branches from the
bottom through the current layer without creating reviews. **Create MR/PR** also creates missing
reviews through the current layer, each targeting its parent branch. Existing reviews are reused,
and the action remains available when a lower layer is missing a review. Upper layers are rebased locally only
when their parent history changed; up-to-date layers stay untouched, including in other worktrees.
Their remote branches and reviews are left unchanged. Publish those layers when they are ready.
Unambiguous local stacks are tracked automatically on their first publish. Rewriting commit
messages or regrouping commits is restricted to the current layer. Its parent is a fixed boundary;
selecting a range cannot include commits from lower layers.

**Update stack** rebases descendant branches onto their local parents without fetching or publishing them.
It leaves the first branch unchanged unless **Include latest base** is enabled, which fetches the
base and rebases the first branch onto it. With this option enabled, merged bottom layers are
removed from the stack and their local branches are deleted after the remaining layers update
successfully. If Git cannot delete a branch, it stays locally outside the stack. Branches with changes not present in the fetched base stay in the stack. Cleanup uses local Git
ancestry and tree comparisons, without querying MR status. Without the option, merged layers are kept. An aligned stack needs no changes; a single layer without
a base update is a no-op. Updating does not push, run post-push hooks, or create reviews.
Deleting a local layer branch removes it from tracking on the next update or push. Commits already
included in surviving descendants are retained and can be split into new layers through **Edit layers**.
Use the publishing actions when you are ready to update remote branches and reviews.
T3 can recover saved layer boundaries after an external rebase when Git records the rebase and the inherited commits remain an unchanged prefix on the stack’s base history. Changed or ambiguous boundaries still require correcting the hierarchy.
Temporary Git lock failures and clean rebase stops are retried automatically. If a persistent error
stops the update, T3 shows Git’s diagnostic and keeps **Continue** and **Abort** available. For file
conflicts, resolve and stage the files in the indicated checkout, then choose **Continue**; **Abort**
restores local branches.
**Untrack** stops T3 maintenance without deleting branches
and disables automatic tracking for those branches. Choose **Update stack** or save the hierarchy in **Edit layers** to enable it again.

Pushing a stack publishes branches through the selected layer and repairs existing MR targets.
It does not create missing MRs; use **Push & create MR** for that.
On GitLab, pushing and creating the stack's MRs also synchronize merge request
dependencies, including on a clean checkout. Each MR depends on its preceding layer's MR once both
exist. Other manual blockers remain unless the new chain still enforces them; T3 preserves those
requirements across later stack edits. Dependency synchronization requires GitLab Premium or Ultimate.

Rebasing requires a clean working tree. Branches checked out in another worktree must be released
before restacking; T3 does not change another checkout. Publishing checks remote branches and stops
for reconciliation when they have diverged instead of overwriting them.

## GitHub stacks

**Merge stack** includes every open layer below the selected PR. **Rebase stack** rewrites remote branches bottom-up and can restart checks. It leaves your checkout alone.

## Issues

Choose **Open issues** in the command palette and **Link to this thread** to track one. Remote writes require `source-control:write`. In **Settings → Source control & issues** connect:

- **Linear** with an API key and project teams. New issues default to the first team. Full URLs can reach other issues your account can access.
- **Jira Cloud** with site, email and [API token](https://id.atlassian.com/manage-profile/security/api-tokens), then bind projects. Service Management comments default to **Internal note**. Choose **Reply to customer** for a public reply.

## Troubleshooting

- **Background fetch or start from origin cannot authenticate, but `git fetch` works**: These fetches never prompt, so T3 Code clears `GIT_ASKPASS` for them. For a noninteractive helper, set both `GIT_ASKPASS` to the helper path and `T3CODE_GIT_PRESERVE_ASKPASS=1` on the host, then restart. This preserves only Git’s helper. SSH prompts and interactive Git Credential Manager dialogs stay disabled, including on Windows. See [service.env](./background-service.md#configure-the-service-environment).
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.

### Run a command after pushing

Set `hooks.afterPush` in `.t3code/vcs.json` to a shell command, a list of shell commands, or a list of argv arrays to run after a successful push. Commands run in order and stop on failure. It runs in the repository working directory. T3 waits for it and reports a non-zero exit as an action failure. Pull request creation runs concurrently with the hook; an up-to-date branch does not run it.

For a stack, these commands run once per changed branch with that branch checked out, including
when resuming publication through **Continue**. Unchanged branches are skipped. If a hook
fails, the remote push remains complete; **Continue** retries the unfinished branch without rerunning
hooks for branches that already finished. Git's native `pre-push` hook still runs once for the atomic
push and receives all of its branch updates together.
