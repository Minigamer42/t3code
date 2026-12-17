# Source control

T3 Code integrates with GitHub, GitLab, Forgejo, Gitea, Bitbucket, Azure DevOps, GitCafe, and Cursor
Origin to clone and publish repositories, create pull requests, and review changes.

## Review turn changes

A turn's changed files and diff show only the turn's own work. When a turn pulls, merges, or
rebases, the files Git brought in are left out. A file stays in the list when the turn edited it,
committed it, or fixed a conflict in it. Use the branch comparison to review everything that changed
against your base branch. Restore still returns the complete saved workspace.

On web and desktop, open the Diff pane source picker and choose **Commits** to review one local
commit at a time. The list shows the newest 100 commits in the branch comparison. A merge commit
shows its changes against its first parent.

A commit link from a supported code host opens in the Diff pane when the thread's repository has
that commit locally, on any branch. Otherwise a pull request commit link opens the pull request. Other
commit links follow your **Open links in** setting; on web, when that opens a new tab, T3 Code first
shows an **Open link** button. Command/Ctrl+Click always opens the link in your browser. Commit links follow the **Open pull requests in T3 Code**
setting in **Settings → Diffs**.

## Connect an account

Install Git and configure authentication on the machine running your T3 Code server. For a remote
environment, do this on the remote machine. After signing in, open **Settings → Source control**
and choose **Rescan**.

### GitHub

T3 Code talks to GitHub's API directly and only needs a token. Any of these works, in this
order of precedence:

1. A token saved in **Settings → Source control → GitHub**. It is kept in the server's secret
   store, and works without the GitHub CLI.
2. `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` with `GH_HOST` for GitHub Enterprise Server) in the
   server's environment.
3. [GitHub CLI](https://cli.github.com/) 2.81.0 or newer, signed in with `gh auth login`.

If `gh` is signed in to several accounts or hosts, expand **GitHub** in the same place to pick
the account each host uses or turn a host off. A saved token or `GH_TOKEN` takes precedence
over that choice; a host turned off stays off either way.

For GitHub Enterprise, sign in with `gh auth login --hostname YOUR_HOST`. T3 Code treats a
custom server name as GitHub once it has a credential for that host.

### Forgejo and Gitea

Install [Forgejo CLI (`fj`)](https://codeberg.org/forgejo-contrib/forgejo-cli) or
[Gitea CLI (`tea`)](https://gitea.com/gitea/tea) 0.16 or later on your T3 Code server.
Sign in with `fj --host https://your-server auth add-token` or `tea login add`.
Repeat for each server you use, including Codeberg.

T3 Code prefers a matching `fj` login and falls back to `tea` when `fj` is unavailable
or has no login for that server. Once an account is selected, failed actions stay on that
account. Settings shows the detected CLI. Forgejo and Gitea share one integration entry.
Servers hosted under a URL subpath, such as `https://example.com/forgejo`, use `tea` because
fj does not preserve the subpath when checking its account.

When cloning or publishing, use a full repository URL to select a specific server.
You can use `owner/repo` when only one fj server is configured, or with your default `tea`
login when fj is unavailable or unconfigured. With multiple fj servers, use the full URL.
If you have multiple `tea` accounts on one server, select one with
`tea login default <login-name>`. Git push and clone also need Git credentials or an SSH key
for that server.

### GitLab

Install [GitLab CLI](https://gitlab.com/gitlab-org/cli), then sign in:

```bash
glab auth login
```

### Bitbucket

Open **Settings → Source control**, expand **Bitbucket**, and enter one of:

- **Access token**: a token created for one repository, project, or workspace. It can only reach
  what it was created for.
- **Atlassian account email** and **API token**: an Atlassian API token for your account. It can
  reach every repository you can. Give it read/write access to repositories and pull requests, plus
  user read access (`read:user:bitbucket`) and workspace read access (`read:workspace:bitbucket`).

A field saves when you leave it, and applies right away. The access token wins when both are saved.
Credentials are saved on the environment's server, so select a remote environment to configure
it. Saved tokens can't be viewed again; enter a new one to replace it, or choose **Remove** to clear
everything saved for Bitbucket.

If no credentials are saved, T3 Code falls back to these variables in the server's environment.
Restart the server after changing them:

```bash
export T3CODE_BITBUCKET_ACCESS_TOKEN="your-access-token"
# or
export T3CODE_BITBUCKET_EMAIL="you@example.com"
export T3CODE_BITBUCKET_API_TOKEN="your-token"
```

For a background service, put these `KEY=VALUE` entries in
[`service.env`](./background-service.md#configure-the-service-environment)
under T3 home, then run `t3 service restart`. Service installation and updates
preserve that file.

### Azure DevOps

Install [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/), add the DevOps extension, and sign in:

```bash
az extension add --name azure-devops
az login
```

### GitCafe

Install the GitCafe CLI and sign in:

```bash
bun install -g @gitcafe/cli
cafe auth login --host https://git.cafe/api
```

Alternatively, open **Settings → Source control**, expand **GitCafe**, and enter a token. It is
kept in the server's secret store, applies right away, and is used before `CAFE_TOKEN` and the
`cafe` login. Or set `CAFE_TOKEN` in the server's environment and restart it. Both tokens are only
sent to `git.cafe`; `CAFE_TOKEN` follows `CAFE_HOST` if you set it. Repositories on
`staging.git.cafe` need their own login with `--host https://staging.git.cafe/api`.

Line comments are not available for GitCafe pull requests yet.
Merging a stack lands it through GitCafe, and updating a branch restacks the layers above it.

### Cursor Origin

Install the [Origin CLI](https://cursor.com/docs/origin/cli) and sign in. Signing in also sets up Git
credentials for `origin.cursor.com`:

```bash
curl -fsSL https://downloads.cursor.com/origin/install.sh | sh
origin auth login
```

If cloning or pushing asks for a username, run `origin auth setup-git` to point Git at the CLI's
credentials again. Origin repositories use HTTPS and are published privately. Repositories mirrored
from GitHub keep their pull requests on GitHub; open those from the GitHub remote.

## Start, clone, or publish a project

To start from nothing, choose **New project** in the command palette (`Cmd/Ctrl+K`), or
**New project** under **Add Project** on any client, and type a name. T3 Code makes a Git
repository in `~/.t3/projects` (the `projects` folder of your T3 data directory) with a README,
an icon, and a first commit, then opens a new thread in it. Until the project has a thread, new
threads work in its folder, even when your default is a new worktree. The folder is named after the project,
like `pinball-stats` for "Pinball Stats". Turn on **Create private repository on GitHub** to also
publish it. If Git has no name or email on that machine, the project is created without the
first commit.

Use **Add Project** in the command palette (`Cmd/Ctrl+K`) to clone a repository. Choose a hosting
provider or paste a Git URL, then choose where to save it. Only GitHub is listed at first. To list
another provider here and in **Publish Repository**, turn on its switch under
**Settings → Source control**. A branch or file page copied from GitHub,
GitLab, GitCafe, Codeberg or Bitbucket also works: T3 Code clones that repository's default branch.
On other hosts, paste the repository's clone URL. The project opens right away while the
clone runs in the background: you can write your first prompt, and sending waits until the files
are in place. A toast tracks progress and lets you cancel; if the clone fails, retry it from the
toast or from the banner above the composer. When the host refuses the machine's SSH key, T3 Code
clones over HTTPS with Git's credentials for that host instead, and the project's remote uses the
HTTPS URL.

To lay clones out like [ghq](https://github.com/x-motemen/ghq), turn on **Clone into host folders**
under **Settings → Threads** (or **Source control** on mobile). Clones then default to
`<host>/<owner>/<repo>` under **Add project starts in**, so set that to `~/ghq` to share ghq's
folders. You can still change the destination before cloning.

For a local Git repository without a remote, **Publish Repository** creates a hosted repository,
adds it as `origin`, and pushes your commits. If there are no commits yet, it creates the remote;
make your first commit before pushing.

## Create a pull request

Use a thread's Git actions to commit, push, and create a pull request. T3 Code can generate commit
messages, review titles, and descriptions from your changes. Descriptions use the published source
and target branches, so push your commits before regenerating a description.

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

An existing fork PR can appear beside the branch even if you pushed without setting an upstream.
If its badge is missing because several remotes hold that branch, set the branch's upstream to
the intended remote with `git branch --set-upstream-to=<remote>/<branch>`.

Choose how commit messages and pull request titles and descriptions are written in
**Settings → Source control → Commits & pull requests**. **Repository conventions** uses the
project's instructions and recent commit subjects. **Custom instructions** applies your own
instructions to commits and pull requests.

**Push** and **Create MR/PR** group pending changes into logical commits before publishing. If there
are no pending changes, they publish the existing commits.

Use **Commit** to immediately group pending changes into logical commits with autogenerated messages. The options button beside **Commit** opens the commit dialog, which defaults
to **Logical commits**, splitting the selected files by responsibility and dependency. The planner
also reads the current branch or stack layer's recent commits and can create `fixup!` commits
for clear follow-ups. These are ready for a later autosquash rebase; committing does not rebase
the branch. Choose
**Single commit** to enter a message or create one commit. Both commit modes offer **Commit on new branch**, using your project’s
branch-naming rules. Use **Rewrite commits** to rebuild existing branch history; on web
and desktop it also offers regenerating selected commit messages without changing code.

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
To commit and push directly to the main ref instead, turn off **Create a feature branch on the
main ref** in the project’s Source control settings. Creating an MR/PR still uses a feature branch.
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

### Run a command after pushing

Add `hooks.afterPush` commands to `.t3code/vcs.json` to run project-specific commands after a
successful push:

For a stack, these commands run once per changed branch with that branch checked out, including
when resuming publication through **Continue**. Unchanged branches are skipped. If a hook
fails, the remote push remains complete; **Continue** retries the unfinished branch without rerunning
hooks for branches that already finished. Git's native `pre-push` hook still runs once for the atomic
push and receives all of its branch updates together.

```json
{
  "hooks": {
    "afterPush": ["./scripts/populate-ci-cache", "./scripts/notify-ci"]
  }
}
```

The commands run sequentially in declaration order through the host shell, with the repository as
their working directory. T3 Code stops at the first non-zero exit status and reports the action as a
failure. When the action also creates a pull or merge request, change-request creation runs
concurrently with the command sequence. The hook does not run when the branch is already up to date
and no push occurs.

To bypass the host shell and preserve argument boundaries, define each command as an argv-style
array instead:

```json
{
  "hooks": {
    "afterPush": [
      ["./scripts/populate-ci-cache", "--ref", "feature/example"],
      ["./scripts/notify-ci"]
    ]
  }
}
```

## Background CI

Create `.t3code/ci.json` to track CI after pushes made through T3, including MCP and stack
publication, and local Git pushes from your IDE or terminal while T3 is running. GitLab is currently supported. Tracking runs on the connected server, persists across
restarts, and leaves checkout actions available. The CI entry shows the pushed revision, job status
and recovery outcome; selecting it returns to the originating thread without switching branches.
Local pushes are detected from Git’s remote-tracking reflogs within about 20 seconds; fetches do not
start tracking. T3 scans configured projects and their thread worktrees. If exactly one thread matches
the pushed branch, the activity links to it; ambiguous pushes are tracked without automatic thread
repair. External pushes start CI tracking and recovery; local `afterPush` hooks still run only for T3
push actions. Pushes made before the server starts are not discovered retrospectively.

Use **Refresh CI** to recheck visible pipelines after retrying jobs in GitLab. Failed or cancelled
entries resume tracking if the pipeline is running again; recovery allowances are preserved.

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

## Review and merge

Open **Pull requests** to review changes and comments, request reviewers, check out a branch,
or merge. You can edit review titles and descriptions and your own comments where the host allows it.
Where you can edit a description, you can also tick its checkboxes from the Summary tab
(the Overview tab on mobile).
GitLab calls these merge requests.

A link to part of a pull request opens that part: a comment or review is marked in the activity, a
changed-line link opens the file at those lines, a checks link opens the checks, and a commit link
opens that commit's changes. On web and desktop, hovering a comment or commit link previews it.

On mobile, **Pull requests** lists reviews across your connected environments. Open a review
to read its description, activity, commits, and changed files. Line comments stay as drafts
until you submit the review. **Work on PR** opens a chat with the review attached; sending
the first message prepares a worktree from the review's branch.

Previously loaded lists, review details, guides, and diff pages remain readable on mobile
without a connection, including after restarting the app. Saved content refreshes when the
environment reconnects; submitting changes requires a connection.

Enable **Remove agent credits when merging** in Settings → Source control to remove recognized
agent co-author and generated-by lines from GitHub merge and squash commit messages. Human
co-authors stay credited. The setting is off by default and projects can override it. It also
applies to auto-merge, but not merge queues or native stack merges. Original commits keep their
messages, so merge and rebase can still retain agent credits in those commits.

On web and desktop, hold **Shift** in the GitHub pull request list for quick actions.
To close several, press **Close**, drag across the rows in the same group, and release.
Press **Escape** before releasing to cancel. Failed closes stay in the list so you can retry them.

GitHub, GitLab, and Azure DevOps support auto-merge while checks are outstanding. GitHub also
supports approving waiting fork workflows and opening a revert pull request for a merged change.

Pull request sharing is off by default. In Settings → Environments → Pull request sharing (Pull
request routing under Environments on mobile), choose **Read PRs** or **Read and act** for each
environment you trust to share its source control access.
Enable both the original environment and the environment answering its requests on this client.
**Read and act** can use broader permissions than the original environment's credential;
only enable it for environments you control and trust. Changing a saved endpoint or removing an
environment clears its permission.

Review details, linked PR status, and permitted review actions can then use another connected
environment signed in to the same account on the same host. Each needs a project on that host.
A connected local environment is preferred for actions and can answer slow or failed reads.
Browsers and mobile clients need a paired environment to use its GitHub credentials.
Credentials stay on their machines. Previously verified credentials remain usable for routing
for ten minutes during a GitHub outage; new credentials must be verified first. An action with
an uncertain result is never automatically retried elsewhere. Listings, diffs, and checkout or
PR creation from Git actions continue to use the project's environment.

For Azure DevOps, use the host website to change comments. Bitbucket does not support reopening a
declined pull request.

### Review guides

Review guides are in beta. Turn on **Review guides** in Settings → Source control to add the
**Guide** tab to pull requests on that server. On mobile, move between stops with **Next**
and the back button; a stale guide offers a rewrite and hides excerpts that no longer match
the current change.

The **Guide** tab gives you a tour of a pull request without reading it line by line: stops
through the change in reading order. Each stop points at the lines worth reading, and a stop marked
**Look closely** has a call only a maintainer can make. Mechanical changes such as renames and
snapshots are grouped at the end, and every changed file appears somewhere on the tour.
Conversations already resolved in review are left out. For a pull request in a stack, the guide
covers that layer only, and may point out what a lower layer introduced or what a higher one uses.

Choose **Write guide** to have the review guide model from Settings → Source control read the
change in a temporary checkout; without one set, the source control writer model is used. Nothing
in the checkout is changed, and a large pull request takes a few minutes; you can go elsewhere in
the app. On web, you are told when the guide is ready; on mobile, return to the guide to check
its progress. Claude and Codex can write guides. The guide is
kept for everyone using this server. To write it again, for example after a push or after changing
the model or instructions, choose **Rewrite guide** from the pull request's **⋯** menu.

On web, while reading a stop, select lines in an excerpt to add a comment to your review or ask an agent
about them; comments wait with the ones from the **Code** tab until you send the review. Choose a
suggested question, or **Ask about this stop**, to open a thread that already knows which stop you
are on. **Finish review** on the last stop opens the review with everything you collected.

Agents can write guides too: ask one to prepare guides for a set of pull requests, and it starts
them for you. Each is read through the project whose checkout has that repository.

To shape guides to your taste, write **Review guide instructions** in Settings → Source control,
such as what to show first or what to skip; projects can override them. They change emphasis and
ordering, not the guide's layout or which files it covers.

### Mark files as viewed

Tick a file off in the **Code** tab once you have read it and it collapses; the toolbar keeps a
running count. A tick belongs to the pull request rather than to a commit, so scoping the tab to a
single commit keeps them. A file pushed to after you cleared it comes back marked **Changed**.

On GitHub these are GitHub's own viewed marks, so a review carries between T3 Code and github.com
in either direction. Forgejo, GitLab, Bitbucket, Azure DevOps, and Cursor Origin expose no record
T3 Code can read, so the server you are connected to keeps them instead: they follow you across the
apps connected to that server, but the host's own site will not show them, and the count reads **viewed in T3 Code**.

On mobile, open a changed file and mark it viewed from its header. Viewed files collapse,
and their marks follow the same rules as on web and desktop.

## Troubleshooting

- **Not authenticated:** run the provider's login command on the server, then rescan. For Bitbucket,
  check the credentials saved in Settings → Source control, or confirm the running server received
  the environment variables.
- **GitHub sign-in cannot be verified:** update GitHub CLI to at least 2.81.0, or save a token in Settings → Source control.
- **Push fails despite a connected account:** check the Git remote's credentials. SSH and HTTPS
  remotes can require separate setup from the hosting provider's API access.
- **A review cannot load:** open it on the host website while resolving connectivity, permissions,
  or rate limits.

## Linked pull requests

A thread can hold several pull requests, including reviews from another repository on the same host.
Use **Link pull request** in the command palette or **Linked pull requests** panel, or right-click a
pull request link in the conversation. Creating a pull request from Git actions links it automatically,
and so does an agent creating one with `gh pr create` or `glab mr create`. Agents can link other
pull requests with the `link_pull_request` tool.

Use **Link pull request to thread** in the command palette to keep a pull request with the thread. From a review
on the Pull requests page, **Link to thread** lets you search for an active thread. The review header
also lists the threads that link to it, including archived threads, so you can return to their context.

Thread badges show a stack's layer count or the current review number with a count of additional
links. Clicking a badge with more than one review opens the **Linked pull requests** panel. On mobile, the Git overview lists linked reviews and their stacks; tap a review to open it.
Linking and unlinking are available in the web and desktop clients.

The **Linked pull requests** panel lists every review and groups stacks. Unlink a review from its
row menu. An unlinked stack layer stays out of later syncs. Open linked reviews refresh on the server;
closed reviews refresh periodically so reopening one on the host is detected. Merged reviews refresh
when requested. Settling a thread refreshes its open and closed reviews once; after that they stop refreshing until you unsettle it. With **Auto-settle merged threads** enabled, a thread can settle after every linked
review is terminal. An open or unsynced link keeps it active.

Ask the agent to watch, monitor, or babysit a pull request and it calls `watch_pull_request`. While
the thread is active, the server checks the pull request every two minutes and wakes the agent when a
check fails or waits for a maintainer's approval, the required checks pass, someone else comments or reviews, or the branch starts to
conflict. On github.com it also wakes the agent, with GitHub's reason, when the merge queue drops
the pull request without merging it. Threads in a project that watch the same pull request share one check. On GitHub, a check
first asks whether anything changed and reads the pull request only when it did, which keeps
watching inside GitHub's rate limit. Comments from your own account do not wake it. Watching ends
when the pull request merges or closes, after 10 wakes in a row that bring only comments, after 8
failed reads in a row, or when you press Stop on the thread. A rate limit only pauses watching.
Settling or archiving a thread also ends all its watches. Unsettle the thread before starting a new
watch. Watching a pull request again does not repeat check or conflict news its last
watch already reported; unlinking the pull request clears that. Subagents cannot watch pull requests; the thread that delegated to them does. To start or stop
it yourself, use the row menu in the **Linked pull requests** panel. In the thread details card, a
watched pull request shows an eye; click it to stop watching.

You can also ask the agent to watch a specific GitLab job by its ID. The job must be queued or
running when the watch starts; if it has already finished, the agent receives its status instead.
Each job watch ends when that exact job finishes, even if a newer pipeline or retry starts.
Several job watches can run together alongside the pull request watch. Ask the agent to stop a
specific job watch, or stop watching the pull request to clear them all.

A watched thread counts as working while the pull request still has checks running, so it stays in
the **Working** section, including after the agent pushes a fix. Once every check has finished,
including review bots that report as checks, the thread returns to your inbox: what happens next is
up to a person. That includes a workflow waiting for a maintainer to approve it, which runs only
once someone does. The watch stays on and still wakes the agent on new comments, failed checks or
conflicts, and a watched thread never auto-settles.

Cross-repository links use a project on the same host. Azure DevOps reviews require a project checked
out from the matching organization and repository.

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

The Pull requests page shows each PR's position in its GitHub stack. Open the stack badge in a
review to navigate its layers. **Merge stack** submits the selected pull request and every unmerged
layer below it to GitHub together, respecting branch rules and merge queues. The confirmation shows
the scope and merge strategy. GitHub rebases the remaining stack after merging.

**Rebase stack** updates remote branches from bottom to top without changing your local checkout.
It can rewrite history and restart checks. If a layer fails, earlier updates remain; resolve that
layer before retrying. GitHub may require manual conflict resolution after a lower layer is amended,
even when its changes look independent. Stack actions require an environment that supports them.
