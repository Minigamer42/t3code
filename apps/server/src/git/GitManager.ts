import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as WorkflowProgress from "./WorkflowProgress.ts";
import type { GitWorkflowProgress, GitWorkflowStep } from "@t3tools/contracts";
import type { GitStartCommitWorkflowInput, GitStartCommitWorkflowResult } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  GitActionProgressEvent,
  GitActionProgressPhase,
  GitCommandError,
  type GitStackStatusResult,
  type GitStackManageInput,
  GitListRewriteableCommitsInput,
  GitListRewriteableCommitsResult,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitRegeneratePullRequestDescriptionInput,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  GitRewriteCommitMessagesInput,
  GitRewriteCommitMessagesResult,
  GitStackedAction,
  VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  VcsStatusResult,
  ModelSelection,
  type ProjectId,
  SourceControlProviderError,
  type SourceControlWritingStyleSettings,
  type ThreadId,
  type ThreadPullRequestKey,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
} from "@t3tools/contracts";
import {
  hasProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import {
  mergeGitStatusParts,
  resolveAutoBranchName,
  sanitizeBranchFragment,
  sanitizeFeatureBranchName,
} from "@t3tools/shared/git";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import {
  type ChangeRequestTerminology,
  UNKNOWN_SOURCE_CONTROL_CLIENT,
} from "@t3tools/source-control-core/shared/definition";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "../sourceControl/threadPullRequests.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { GitManagerError, GitPullRequestMaterializationError } from "@t3tools/contracts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { sanitizeCommitSubject } from "@t3tools/provider-core/server/textGenerationUtils";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../textGeneration/TextGenerationPresets.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  extractBranchNameFromRemoteRef,
  parseRemoteNames,
  parseRemoteRefWithRemoteNames,
} from "./remoteRefs.ts";
import * as StackReviewDependencies from "./StackReviewDependencies.ts";
import * as BranchStackWorkflow from "./BranchStackWorkflow.ts";
import { detachStackFrame } from "./detachStackFrame.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { GitManagerServiceError } from "@t3tools/contracts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isNonRepositoryGitStderr } from "../vcs/GitVcsDriverCore.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type { ChangeRequest } from "@t3tools/contracts";
import { runLogicalCommitWorkflow } from "./LogicalCommitWorkflow.ts";
import { readChangeRequestContext } from "./ChangeRequestContext.ts";
import {
  buildMergeRequestCreationBody,
  stripMergeRequestCreationActions,
} from "./MergeRequestCreation.ts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly onPush?: (
    cwd: string,
    branch: string,
    remoteName?: string,
  ) => Effect.Effect<void, GitManagerError>;
  readonly actionId?: string;
  readonly progressReporter?: GitActionProgressReporter;
  readonly onPullRequest?: (
    pr: GitRunStackedActionResult["pr"],
    source: "created" | "stack",
  ) => Effect.Effect<void>;
}

export interface GitLocalStatusOptions {
  /** Defaults to true. The branch-wide totals cost about half of a local status read. */
  readonly includeBranchChanges?: boolean;
}

export interface GitRemoteStatusOptions extends GitVcsDriver.GitRemoteStatusOptions {
  readonly refreshMissingPullRequest?: boolean;
}

export type GitBranchPullRequest = NonNullable<VcsStatusResult["pr"]> & {
  readonly repositoryKey: string | null;
  readonly updatedAt: string | null;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly headSha?: string | null;
};

interface SourceControlTextGenerationSettings {
  readonly modelSelection: ModelSelection;
  readonly projectId: ProjectId | null;
  readonly style: SourceControlWritingStyleSettings;
  readonly instructions?: string;
}

export class GitManager extends Context.Service<
  GitManager,
  {
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    /**
     * refresh queries the host; freshGitState rereads only git state and is required before persisting.
     * A merged or closed answer is confirmed against git state unless confirmTerminal is false;
     * callers that opt out confirm before acting on it.
     */
    readonly branchPullRequest: (
      input: { readonly cwd: string; readonly branch: string },
      options?: {
        readonly refresh?: boolean;
        readonly freshGitState?: boolean;
        readonly confirmTerminal?: boolean;
      },
    ) => Effect.Effect<GitBranchPullRequest | null, GitManagerServiceError>;
    /** Whether T3 checked this pull request out onto the branch, which ties it to later threads. */
    readonly checkedOutPullRequest: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly url: string;
    }) => Effect.Effect<boolean>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly createFeatureBranch: (input: {
      readonly cwd: string;
      readonly expectedBranch: string | null;
      readonly filePaths?: readonly string[];
      readonly settings: SourceControlTextGenerationSettings;
    }) => Effect.Effect<string, GitManagerServiceError>;
    readonly runCommitWorkflow: (input: {
      readonly request: GitStartCommitWorkflowInput;
      readonly modelSelection: ModelSelection;
      readonly style: SourceControlWritingStyleSettings;
    }) => Effect.Effect<GitStartCommitWorkflowResult, GitManagerServiceError>;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    readonly subscribePullRequestStateChanges: Effect.Effect<
      Stream.Stream<ThreadPullRequestKey>,
      never,
      Scope.Scope
    >;
    readonly withActionProgress: <A, E, R>(
      cwd: string,
      label: string,
      action: (report: (label: string) => Effect.Effect<void>) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | GitManagerError, R>;
    readonly subscribeWorkflowProgress: (input: {
      readonly cwd: string;
    }) => Stream.Stream<GitWorkflowProgress | null>;
    readonly stackStatus: (input: {
      readonly cwd: string;
      readonly localOnly?: boolean;
    }) => Effect.Effect<GitStackStatusResult, GitManagerServiceError>;
    readonly manageStack: (
      input: GitStackManageInput,
    ) => Effect.Effect<GitStackStatusResult, GitManagerServiceError>;
    readonly listRewriteableCommits: (
      input: GitListRewriteableCommitsInput,
    ) => Effect.Effect<GitListRewriteableCommitsResult, GitManagerServiceError>;
    readonly generatePullRequestDescription: (
      input: GitRegeneratePullRequestDescriptionInput,
    ) => Effect.Effect<
      GitResolvePullRequestResult & { readonly title: string; readonly body: string },
      GitManagerServiceError
    >;
    readonly rewriteCommitMessages: (
      input: GitRewriteCommitMessagesInput,
    ) => Effect.Effect<GitRewriteCommitMessagesResult, GitManagerServiceError>;
  }
>()("t3/git/GitManager") {}

const AFTER_PUSH_TIMEOUT_MS = 30 * 60_000;
const MAX_REWRITEABLE_COMMITS = 50;
const MAX_COMMIT_MESSAGE_PATCH_BYTES = 2_000_000;
const MAX_PROGRESS_TEXT_LENGTH = 500;
const SHORT_SHA_LENGTH = 7;
const TOAST_DESCRIPTION_MAX = 72;
const STATUS_RESULT_CACHE_TTL = Duration.seconds(1);
const STATUS_RESULT_CACHE_CAPACITY = 2_048;
const PR_LOOKUP_CACHE_TTL = Duration.seconds(60);
const PR_LOOKUP_NO_OPEN_PR_CACHE_TTL = Duration.minutes(5);
const PR_LOOKUP_FAILURE_BASE_TTL = Duration.seconds(20);
const PR_LOOKUP_FAILURE_MAX_TTL = Duration.minutes(15);
const PR_LOOKUP_CACHE_CAPACITY = 2_048;
const PR_LOOKUP_GIT_STATE_TTL = Duration.minutes(5);
const SETTLED_PR_LOOKUP_RECHECK_INTERVAL = Duration.minutes(15);
// Shared by every background caller (backfill, settlement, cleanup), so startup discovery
// cannot fill the git and forge process slots that foreground work also needs.
const BRANCH_PR_LOOKUP_CONCURRENCY = 4;
const isSourceControlProviderError = Schema.is(SourceControlProviderError);
const isGitManagerError = Schema.is(GitManagerError);

/**
 * Throttled lookups fail fast, so a flat failure TTL would retry faster than a healthy
 * lookup refreshes. Backing off per branch keeps a 429 from becoming sustained pressure.
 */
function prLookupFailureTtl(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const backoffMs = Duration.toMillis(PR_LOOKUP_FAILURE_BASE_TTL) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(backoffMs), PR_LOOKUP_FAILURE_MAX_TTL);
}
type StripProgressContext<T> = T extends any ? Omit<T, "actionId" | "cwd" | "action"> : never;
type GitActionProgressPayload = StripProgressContext<GitActionProgressEvent>;
type GitActionProgressEmitter = (event: GitActionProgressPayload) => Effect.Effect<void, never>;

function isNotGitRepositoryError(error: GitCommandError): boolean {
  return isNonRepositoryGitStderr(error.message);
}

interface OpenPrInfo {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

interface PullRequestInfo extends OpenPrInfo, PullRequestHeadRemoteInfo {
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  closedAt?: string | null;
  mergedAt?: string | null;
  updatedAt: Option.Option<DateTime.Utc>;
  headSha?: string | undefined;
}

const pullRequestUpdatedAtDescOrder: Order.Order<PullRequestInfo> = Order.mapInput(
  Order.flip(Option.makeOrder(DateTime.Order)),
  (pullRequest) => pullRequest.updatedAt,
);

interface ResolvedPullRequest {
  number: number;
  title: string;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: "open" | "closed" | "merged";
}

interface PullRequestHeadRemoteInfo {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}

interface BranchHeadContext {
  localBranch: string;
  headBranch: string;
  headSelectors: ReadonlyArray<string>;
  preferredHeadSelector: string;
  remoteName: string | null;
  headRemoteUrlKey: string | null;
  targetRemoteUrlKey: string | null;
  headRepositoryNameWithOwner: string | null;
  headRepositoryOwnerLogin: string | null;
  isCrossRepository: boolean;
}

export function pullRequestRepositoryKey(value: string): string | null {
  const repositoryUrl = sourceControlDefinitions.parseChangeRequestUrl(value)?.link.repositoryUrl;
  return repositoryUrl === undefined
    ? null
    : sourceControlDefinitions.repositoryKeyFromRemote(repositoryUrl);
}

/** Null when the host did not name the repository the head lives in. */
function resolveHeadRepositoryNameWithOwner(pullRequest: PullRequestHeadRemoteInfo): string | null {
  return normalizeOptionalString(pullRequest.headRepositoryNameWithOwner);
}

// Both names `resolvePullRequestWorktreeLocalBranchName` gives a fork pull request's branch.
function isPullRequestWorktreeLocalBranchName(branch: string): boolean {
  return /^t3code[/-]pr-\d+[/-]/u.test(branch);
}

function resolvePullRequestWorktreeLocalBranchName(
  pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
  localBranches: ReadonlySet<string>,
): string {
  if (!pullRequest.isCrossRepository) {
    return pullRequest.headBranch;
  }

  const sanitizedHeadBranch = sanitizeBranchFragment(pullRequest.headBranch).trim();
  const suffix = sanitizedHeadBranch.length > 0 ? sanitizedHeadBranch : "head";
  // Git cannot create a ref whose path is a parent or child of an existing one (`t3code` blocks `t3code/...`).
  const isCreatable = (name: string) =>
    !name
      .split("/")
      .slice(0, -1)
      .some((_, index, segments) => localBranches.has(segments.slice(0, index + 1).join("/"))) &&
    ![...localBranches].some((branch) => branch.startsWith(`${name}/`));
  const preferred = `t3code/pr-${pullRequest.number}/${suffix}`;
  if (isCreatable(preferred)) {
    return preferred;
  }
  const flat = `t3code-pr-${pullRequest.number}-${suffix.replaceAll("/", "-")}`;
  for (let attempt = 1; ; attempt++) {
    const candidate = attempt === 1 ? flat : `${flat}-${attempt}`;
    if (isCreatable(candidate)) {
      return candidate;
    }
  }
}

export function parseRepositoryNameWithOwnerFromRemoteUrl(
  url: string | null,
  provider?: Pick<
    SourceControlProvider.SourceControlProvider["Service"],
    "repositoryNameFromRemoteUrl"
  >,
): string | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) return null;
  return (
    provider?.repositoryNameFromRemoteUrl?.(trimmed) ??
    SourceControlProvider.repositoryPathFromRemoteUrl(trimmed)
  );
}

function parseRepositoryOwnerLogin(nameWithOwner: string | null): string | null {
  const trimmed = nameWithOwner?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  // The first segment only: a nested path's owner is its top-level group. The full path
  // distinguishes subgroups.
  const [ownerLogin] = trimmed.split("/");
  const normalizedOwnerLogin = ownerLogin?.trim() ?? "";
  return normalizedOwnerLogin.length > 0 ? normalizedOwnerLogin : null;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalRepositoryNameWithOwner(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

function normalizeOptionalOwnerLogin(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

interface PullRequestHeadIdentity {
  readonly repositoryNameWithOwner: string | null;
  readonly ownerLogin: string | null;
}

function resolveExpectedHeadIdentity(
  headContext: Pick<BranchHeadContext, "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin">,
): PullRequestHeadIdentity {
  const repositoryNameWithOwner = normalizeOptionalRepositoryNameWithOwner(
    headContext.headRepositoryNameWithOwner,
  );
  return {
    repositoryNameWithOwner,
    ownerLogin:
      normalizeOptionalOwnerLogin(headContext.headRepositoryOwnerLogin) ??
      parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
}

function resolvePullRequestHeadIdentity(pr: PullRequestInfo): PullRequestHeadIdentity {
  const repositoryNameWithOwner = normalizeOptionalRepositoryNameWithOwner(
    resolveHeadRepositoryNameWithOwner(pr),
  );
  return {
    repositoryNameWithOwner,
    ownerLogin:
      normalizeOptionalOwnerLogin(pr.headRepositoryOwnerLogin) ??
      parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
}

export function matchesBranchHeadContext(
  pr: PullRequestInfo,
  headContext: Pick<
    BranchHeadContext,
    "headBranch" | "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin" | "isCrossRepository"
  >,
): boolean {
  if (pr.headRefName !== headContext.headBranch) {
    return false;
  }

  const expectedHead = resolveExpectedHeadIdentity(headContext);
  const pullRequestHead = resolvePullRequestHeadIdentity(pr);

  if (expectedHead.repositoryNameWithOwner) {
    if (pullRequestHead.repositoryNameWithOwner) {
      if (expectedHead.repositoryNameWithOwner !== pullRequestHead.repositoryNameWithOwner) {
        return false;
      }
    }
    if (expectedHead.ownerLogin && pullRequestHead.ownerLogin) {
      if (expectedHead.ownerLogin !== pullRequestHead.ownerLogin) {
        return false;
      }
    }
  }

  if (expectedHead.ownerLogin && pullRequestHead.ownerLogin) {
    if (expectedHead.ownerLogin !== pullRequestHead.ownerLogin) {
      return false;
    }
  }

  if (headContext.isCrossRepository) {
    if (pr.isCrossRepository === false) {
      return false;
    }
    if (
      (expectedHead.repositoryNameWithOwner || expectedHead.ownerLogin) &&
      !pullRequestHead.repositoryNameWithOwner &&
      !pullRequestHead.ownerLogin
    ) {
      return false;
    }
    return true;
  }

  if (pr.isCrossRepository === true) {
    if (
      (!expectedHead.repositoryNameWithOwner && !expectedHead.ownerLogin) ||
      (!pullRequestHead.repositoryNameWithOwner && !pullRequestHead.ownerLogin)
    ) {
      return false;
    }
  }

  return true;
}

function toPullRequestInfo(summary: ChangeRequest): PullRequestInfo {
  return {
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    ...(summary.headSha !== undefined ? { headSha: summary.headSha } : {}),
    state: summary.state ?? "open",
    ...(summary.isDraft === true ? { isDraft: true } : {}),
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    updatedAt: summary.updatedAt,
    ...(summary.isCrossRepository !== undefined
      ? { isCrossRepository: summary.isCrossRepository }
      : {}),
    ...(summary.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner }
      : {}),
    ...(summary.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin }
      : {}),
  };
}

function limitContext(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n[truncated]`;
}

function shortenSha(sha: string | undefined): string | null {
  if (!sha) return null;
  return sha.slice(0, SHORT_SHA_LENGTH);
}

function truncateText(
  value: string | undefined,
  maxLength = TOAST_DESCRIPTION_MAX,
): string | undefined {
  if (!value) return undefined;
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return "...".slice(0, maxLength);
  return `${value.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function withDescription(title: string, description: string | undefined) {
  return description ? { title, description } : { title };
}

type GitActionCompletionCommit = GitRunStackedActionResult["commit"] & {
  readonly subjects?: ReadonlyArray<string>;
};

interface GitActionCompletionResult {
  readonly action: GitRunStackedActionResult["action"];
  readonly branch: GitRunStackedActionResult["branch"];
  readonly commit: GitActionCompletionCommit;
  readonly push: GitRunStackedActionResult["push"];
  readonly pr: GitRunStackedActionResult["pr"];
}

function summarizeGitActionResult(
  result: Pick<GitActionCompletionResult, "branch" | "commit" | "push" | "pr">,
  terms: ChangeRequestTerminology,
): {
  title: string;
  description?: string;
} {
  if (
    result.pr.status === "created" ||
    (result.pr.status === "opened_existing" && result.push.status !== "pushed")
  ) {
    const prNumber = result.pr.number ? ` #${result.pr.number}` : "";
    const title = `${result.pr.status === "created" ? "Created" : "Opened"} ${terms.shortLabel}${prNumber}`;
    return withDescription(title, truncateText(result.pr.title));
  }

  if (result.push.status === "pushed") {
    const shortSha = shortenSha(result.commit.commitSha);
    const branch = result.push.upstreamBranch ?? result.push.branch;
    const pushedCommitPart = shortSha ? ` ${shortSha}` : "";
    const branchPart = branch ? ` to ${branch}` : "";
    return withDescription(
      `Pushed${pushedCommitPart}${branchPart}`,
      truncateText(result.commit.subject),
    );
  }

  if (result.commit.status === "created") {
    if ((result.commit.commitCount ?? 1) > 1) {
      const subjects = result.commit.subjects
        ?.map((subject) => truncateText(subject))
        .filter((subject): subject is string => subject !== undefined);
      return withDescription(
        `Created ${result.commit.commitCount} commits`,
        subjects && subjects.length > 0 ? subjects.join("\n") : truncateText(result.commit.subject),
      );
    }
    const shortSha = shortenSha(result.commit.commitSha);
    const title = shortSha ? `Committed ${shortSha}` : "Committed changes";
    return withDescription(title, truncateText(result.commit.subject));
  }

  if (result.branch.status === "created") {
    return { title: `Created ${result.branch.name}` };
  }

  return { title: "Done" };
}

// A backstop for models that ignore the preset's lowercase instruction; acronyms and names like GitHub are left alone.
const CONVENTIONAL_CAPITALIZED_DESCRIPTION =
  /^([a-z]+(?:\([^)\n]*\))?!?: )([A-Z][a-z]*)(?![A-Za-z0-9])/;

function sanitizeCommitMessage(
  generated: {
    subject: string;
    body: string;
    branch?: string | undefined;
  },
  conventionalCommits: boolean,
): {
  subject: string;
  body: string;
  branch?: string | undefined;
} {
  const trimmedSubject = sanitizeCommitSubject(generated.subject);
  const subject = conventionalCommits
    ? trimmedSubject.replace(
        CONVENTIONAL_CAPITALIZED_DESCRIPTION,
        (_, prefix: string, word: string) => prefix + word.toLowerCase(),
      )
    : trimmedSubject;
  return {
    subject,
    body: generated.body.trim(),
    ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
  };
}

function sanitizeProgressText(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= MAX_PROGRESS_TEXT_LENGTH) {
    return trimmed;
  }
  return trimmed.slice(0, MAX_PROGRESS_TEXT_LENGTH).trimEnd();
}

interface CommitAndBranchSuggestion {
  subject: string;
  body: string;
  branch?: string | undefined;
  commitMessage: string;
}

interface CommitObjectDetails {
  readonly sha: string;
  readonly treeSha: string;
  readonly parentShas: readonly string[];
  readonly authorName: string;
  readonly authorEmail: string;
  readonly authorDate: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly committerDate: string;
  readonly message: string;
  readonly signed: boolean;
}

function parseCommitIdentity(
  value: string,
): { readonly name: string; readonly email: string; readonly date: string } | null {
  const match = /^(.*) <([^<>]*)> (\d+) ([+-]\d{4})$/.exec(value);
  if (!match?.[1] || match[2] === undefined || !match[3] || !match[4]) {
    return null;
  }
  return {
    name: match[1],
    email: match[2],
    date: `${match[3]} ${match[4]}`,
  };
}

function parseCommitObject(sha: string, raw: string): CommitObjectDetails | null {
  const separatorIndex = raw.indexOf("\n\n");
  if (separatorIndex < 0) {
    return null;
  }
  const headers = raw.slice(0, separatorIndex).split("\n");
  const treeSha = headers
    .find((line) => line.startsWith("tree "))
    ?.slice(5)
    .trim();
  const parentShas = headers
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice(7).trim());
  const author = parseCommitIdentity(
    headers.find((line) => line.startsWith("author "))?.slice(7) ?? "",
  );
  const committer = parseCommitIdentity(
    headers.find((line) => line.startsWith("committer "))?.slice(10) ?? "",
  );
  if (!treeSha || !author || !committer) {
    return null;
  }
  return {
    sha,
    treeSha,
    parentShas,
    authorName: author.name,
    authorEmail: author.email,
    authorDate: author.date,
    committerName: committer.name,
    committerEmail: committer.email,
    committerDate: committer.date,
    message: raw.slice(separatorIndex + 2),
    signed: headers.some((line) => line.startsWith("gpgsig ") || line.startsWith("gpgsig-sha256 ")),
  };
}

function isCommitAction(
  action: GitStackedAction,
): action is "commit" | "commit_push" | "commit_push_pr" {
  return action === "commit" || action === "commit_push" || action === "commit_push_pr";
}

function formatCommitMessage(subject: string, body: string): string {
  const trimmedBody = body.trim();
  if (trimmedBody.length === 0) {
    return subject;
  }
  return `${subject}\n\n${trimmedBody}`;
}

function removeBuiltInFeaturePrefix(
  branch: string,
  naming: VcsProjectConfig.VcsBranchNamingConfig,
): string {
  const sanitized = sanitizeBranchFragment(branch);
  if (naming.defaultPrefix === "feature" && !naming.preserveNamespaces) {
    return sanitized;
  }
  return sanitized.startsWith("feature/") ? sanitized.slice("feature/".length) : sanitized;
}

function parseCustomCommitMessage(raw: string): { subject: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return null;
  }

  const [firstLine, ...rest] = normalized.split("\n");
  const subject = firstLine?.trim() ?? "";
  if (subject.length === 0) {
    return null;
  }

  return {
    subject,
    body: rest.join("\n").trim(),
  };
}

// A branch remote of "." tracks another local branch, which no change request can have as its head.
function publishedRemoteName(branchRemote: string | null): string | null {
  return branchRemote === "." ? null : branchRemote;
}

function headBranchProbe(
  provider: SourceControlProvider.SourceControlProvider["Service"],
  headSelectors: ReadonlyArray<string>,
  state: "open" | "all",
  ownerHeadSelector?: string,
) {
  return (
    provider.headBranchProbe?.({ headSelectors, state, ownerHeadSelector }) ?? {
      headSelectors,
      limit: state === "open" ? 1 : 20,
    }
  );
}

function appendUnique(values: string[], next: string | null | undefined): void {
  const trimmed = next?.trim() ?? "";
  if (trimmed.length === 0 || values.includes(trimmed)) {
    return;
  }
  values.push(trimmed);
}

function toStatusPr(pr: PullRequestInfo): {
  number: number;
  title: string;
  url: string;
  baseRef: string;
  headRef: string;
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  updatedAt: string | null;
} {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseRef: pr.baseRefName,
    headRef: pr.headRefName,
    state: pr.state,
    ...(pr.isDraft === true ? { isDraft: true } : {}),
    updatedAt: Option.match(pr.updatedAt, {
      onNone: () => null,
      onSome: (updatedAt) => DateTime.formatIso(updatedAt),
    }),
  };
}

function normalizePullRequestReference(reference: string): string {
  const trimmed = reference.trim();
  const hashNumber = /^#(\d+)$/.exec(trimmed);
  return hashNumber?.[1] ?? trimmed;
}

function toResolvedPullRequest(pr: {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  state?: "open" | "closed" | "merged";
}): ResolvedPullRequest {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    state: pr.state ?? "open",
  };
}

function shouldPreferSshRemote(url: string | null): boolean {
  if (!url) return false;
  return isSshRemoteUrl(url);
}

function toPullRequestHeadRemoteInfo(pr: {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}): PullRequestHeadRemoteInfo {
  return {
    ...(pr.isCrossRepository !== undefined ? { isCrossRepository: pr.isCrossRepository } : {}),
    ...(pr.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: pr.headRepositoryNameWithOwner }
      : {}),
    ...(pr.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: pr.headRepositoryOwnerLogin }
      : {}),
  };
}

export const make = Effect.gen(function* () {
  const branchStacks = yield* BranchStackWorkflow.make;
  const stackReviewDependencies = yield* StackReviewDependencies.make;
  const workflowProgress = yield* WorkflowProgress.make;
  const gitCore = yield* GitVcsDriver.GitVcsDriver;
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const random = yield* SecureRandom.SecureRandom;
  const vcsProjectConfig = yield* VcsProjectConfig.VcsProjectConfig;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const hostPlatform = yield* HostProcess.Platform;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const sourceControlProvider = (cwd: string) => sourceControlProviders.resolve({ cwd });
  // Git fetches from a remote's first URL; `config --get` returns the last of several.
  const readRemoteUrl = (cwd: string, remoteName: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRemoteUrl",
        cwd,
        args: ["config", "--get-all", `remote.${remoteName}.url`],
        allowNonZeroExit: true,
      })
      .pipe(Effect.map((result) => result.stdout.split("\n", 1)[0]?.trim() || null));
  const changeRequestTermsFor = Effect.fn("GitManager.changeRequestTermsFor")(function* (
    cwd: string,
  ) {
    return yield* sourceControlProvider(cwd).pipe(
      Effect.map((provider) => sourceControlDefinitions.get(provider.kind).changeRequest),
      Effect.orElseSucceed(() => UNKNOWN_SOURCE_CONTROL_CLIENT.changeRequest),
    );
  });
  const sourceControlProviderForStatus = Effect.fn("GitManager.sourceControlProviderForStatus")(
    function* (cwd: string) {
      const provider = yield* sourceControlProvider(cwd);
      if (provider.kind === "unknown") {
        return null;
      }
      return (yield* sourceControlProviders.isAvailable(provider.kind)) ? provider : null;
    },
  );
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectSettingsFor = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly threadId?: ThreadId | undefined;
    readonly projectId?: ProjectId | undefined;
  }) {
    const settings = yield* serverSettingsService.getSettings;
    if (!hasProjectSettingsOverrides(settings))
      return { settings, projectId: null as ProjectId | null };
    const threadProjectId =
      input.threadId === undefined
        ? null
        : yield* threads.getThreadShell(input.threadId).pipe(
            Effect.map((thread) => thread?.projectId ?? null),
            Effect.orElseSucceed(() => null),
          );
    const projectId =
      threadProjectId ??
      input.projectId ??
      (yield* projects.findActiveByWorkspaceRoot(input.cwd).pipe(
        Effect.map((project) => Option.getOrNull(project)?.projectId ?? null),
        Effect.orElseSucceed(() => null),
      ));
    return { settings: resolveProjectSettings(settings, projectId).settings, projectId };
  });
  // Hands the base T3 recorded for a branch to the host, whose own tools may keep it elsewhere.
  // Best-effort: nothing T3 does reads it back from there.
  const shareBranchBase = Effect.fn("GitManager.shareBranchBase")(function* (
    cwd: string,
    branch: string,
  ) {
    const baseBranch = yield* gitCore
      .readBranchBase(cwd, branch)
      .pipe(Effect.orElseSucceed(() => null));
    if (baseBranch === null) return;
    const provider = yield* sourceControlProvider(cwd).pipe(Effect.orElseSucceed(() => null));
    yield* provider?.recordBranchBase?.({ cwd, branch, baseBranch }) ?? Effect.void;
  });
  const pushCurrentBranch = Effect.fn("GitManager.pushCurrentBranch")(function* (
    cwd: string,
    branch: string | null,
    options?: { readonly forceWithLease?: boolean },
  ) {
    return yield* gitCore.pushCurrentBranch(cwd, branch, options);
  });
  const readWorktreeCreationSettings = serverSettingsService.getSettings.pipe(
    Effect.map((settings) => ({
      worktreesDirectory: settings.worktreesDirectory,
      fastCheckout: settings.fastWorktreeCheckout,
    })),
    Effect.orElseSucceed(() => ({ worktreesDirectory: "" })),
  );
  // Turning fast checkout off deletes its cache right away, not at the next worktree.
  yield* serverSettingsService.streamChanges.pipe(
    Stream.map((settings) => settings.fastWorktreeCheckout),
    Stream.changes,
    Stream.filter((enabled) => !enabled),
    Stream.runForEach(() => gitCore.clearWorktreeCheckoutCache),
    Effect.forkScoped,
  );
  const createWorktree: GitManager["Service"]["createWorktree"] = Effect.fn(
    "GitManager.createWorktree",
  )(function* (input, options) {
    const submodules =
      options?.submodules !== undefined
        ? options.submodules
        : yield* projectSettingsFor(input).pipe(
            Effect.map(({ settings }) => settings.worktreeSubmodules),
            Effect.orElseSucceed(() => null),
          );
    const result = yield* gitCore.createWorktree(input, {
      ...(yield* readWorktreeCreationSettings),
      ...options,
      submodules,
    });
    return result;
  });

  const readRepositoryInstructions = Effect.fn("GitManager.readRepositoryInstructions")(
    function* (cwd: string, fileName: string) {
      // Worktrees can share instructions through symlinks to files outside the project.
      const instructionPath = yield* fileSystem.realPath(path.join(cwd, fileName));
      const info = yield* fileSystem.stat(instructionPath);
      if (info.type !== "File" || info.size > ByteSize.bytes(20_000)) {
        return "";
      }
      return (yield* fileSystem.readFileString(instructionPath)).trim();
    },
    Effect.orElseSucceed(() => ""),
  );

  const readRecentCommitSubjects = (cwd: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRecentCommitSubjects",
        cwd,
        args: ["log", "-n", "20", "--no-merges", "--no-show-signature", "--pretty=format:%s"],
      })
      .pipe(
        Effect.map((result) =>
          result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        ),
        Effect.orElseSucceed(() => []),
      );

  const resolveBaseStylePolicy = Effect.fn("GitManager.resolveBaseStylePolicy")(function* (
    cwd: string,
    settings: SourceControlTextGenerationSettings,
  ) {
    switch (settings.style.mode) {
      case "conventional_commits":
        return conventionalCommitsTextGenerationPolicy;
      case "custom":
        return customTextGenerationPolicy(
          settings.style.customInstructions
            ? {
                commitInstructions: settings.style.customInstructions,
                changeRequestInstructions: settings.style.customInstructions,
              }
            : {},
        );
      case "repo_conventions": {
        const subjects = yield* readRecentCommitSubjects(cwd);
        const agentInstructions = yield* readRepositoryInstructions(cwd, "AGENTS.md");
        const isClaudeWriter =
          settings.modelSelection.instanceId === "claudeAgent" ||
          (yield* providerRegistry.getProviders).some(
            (provider) =>
              provider.instanceId === settings.modelSelection.instanceId &&
              provider.driver === "claudeAgent",
          );
        const claudeInstructions = isClaudeWriter
          ? yield* readRepositoryInstructions(cwd, "CLAUDE.md")
          : "";
        const examples = [
          ...(subjects.length > 0
            ? [["Recent commit subjects from this repository:", ...subjects].join("\n")]
            : []),
          ...(agentInstructions ? [`Local AGENTS.md:\n${agentInstructions}`] : []),
          // CLAUDE.md is often a symlink or copy of AGENTS.md; skip the duplicate.
          ...(claudeInstructions && claudeInstructions !== agentInstructions
            ? [`Local CLAUDE.md:\n${claudeInstructions}`]
            : []),
        ].join("\n\n");
        if (!examples) {
          return repositoryConventionsTextGenerationPolicy;
        }
        return {
          ...repositoryConventionsTextGenerationPolicy,
          commitInstructions: `${repositoryConventionsTextGenerationPolicy.commitInstructions}\n\n${examples}`,
          changeRequestInstructions: `${repositoryConventionsTextGenerationPolicy.changeRequestInstructions}\n\n${examples}`,
        };
      }
    }
  });
  const resolveStylePolicy = Effect.fn("GitManager.resolveStylePolicy")(function* (
    cwd: string,
    settings: SourceControlTextGenerationSettings,
  ) {
    const policy = yield* resolveBaseStylePolicy(cwd, settings);
    if (!settings.instructions) return policy;
    return {
      ...policy,
      commitInstructions: [policy.commitInstructions, settings.instructions]
        .filter(Boolean)
        .join("\n\n"),
      changeRequestInstructions: [policy.changeRequestInstructions, settings.instructions]
        .filter(Boolean)
        .join("\n\n"),
    };
  });
  const randomUUIDv4 = (cwd: string) =>
    random.uuidV4().pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "randomUUIDv4",
            cwd,
            detail: "Failed to generate Git operation identifier.",
            cause,
          }),
      ),
    );

  const runAfterPushHook = Effect.fn("runAfterPushHook")(function* (cwd: string) {
    const { afterPush } = yield* vcsProjectConfig.resolveHooks({ cwd });
    if (afterPush === null) {
      return;
    }

    const shell =
      hostPlatform === "win32"
        ? yield* Config.String("ComSpec").pipe(
            Config.withDefault("cmd.exe"),
            Effect.orElseSucceed(() => "cmd.exe"),
          )
        : "/bin/sh";

    yield* Effect.forEach(afterPush, (configuredCommand) => {
      const processCommand =
        typeof configuredCommand === "string"
          ? {
              command: shell,
              args:
                hostPlatform === "win32"
                  ? ["/d", "/s", "/c", configuredCommand]
                  : ["-lc", configuredCommand],
            }
          : {
              command: configuredCommand[0],
              args: configuredCommand.slice(1),
            };

      return vcsProcess
        .run({
          operation: "GitManager.runAfterPushHook",
          ...processCommand,
          cwd,
          timeoutMs: AFTER_PUSH_TIMEOUT_MS,
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new GitManagerError({
                operation: "runAfterPushHook",
                cwd,
                detail: `The configured hooks.afterPush command ${JSON.stringify(configuredCommand)} failed (cwd: ${JSON.stringify(cwd)}).`,
                cause,
              }),
          ),
          Effect.flatMap((result) =>
            result.exitCode === 0
              ? Effect.void
              : Effect.fail(
                  new GitManagerError({
                    operation: "runAfterPushHook",
                    cwd,
                    detail: `The configured hooks.afterPush command ${JSON.stringify(configuredCommand)} failed with exit code ${result.exitCode} (cwd: ${JSON.stringify(cwd)}).`,
                    diagnostics: [
                      result.stderr.trim() && `stderr:\n${result.stderr.trim().slice(0, 990)}`,
                      result.stdout.trim() && `stdout:\n${result.stdout.trim().slice(0, 990)}`,
                    ]
                      .filter(Boolean)
                      .join("\n\n"),
                  }),
                ),
          ),
        );
    }).pipe(Effect.asVoid);
  });

  const completePush = Effect.fn("GitManager.completePush")(function* (
    cwd: string,
    branch: string,
  ) {
    yield* shareBranchBase(cwd, branch);
    yield* runAfterPushHook(cwd);
  });

  const createProgressEmitter = (
    input: { cwd: string; action: GitStackedAction },
    options?: GitRunStackedActionOptions,
  ) =>
    (options?.actionId === undefined
      ? randomUUIDv4(input.cwd)
      : Effect.succeed(options.actionId)
    ).pipe(
      Effect.map((actionId) => {
        const reporter = options?.progressReporter;
        const emit = (event: GitActionProgressPayload) =>
          reporter
            ? reporter.publish({
                actionId,
                cwd: input.cwd,
                action: input.action,
                ...event,
              } as GitActionProgressEvent)
            : Effect.void;

        return {
          actionId,
          emit,
        };
      }),
    );

  const pullRequestHostOptions = (url: string) => {
    const host = URL.parse(url)?.host;
    return host ? { host } : {};
  };

  const configurePullRequestHeadUpstreamBase = Effect.fn("configurePullRequestHeadUpstream")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";
      if (repositoryNameWithOwner.length === 0 && pullRequest.isCrossRepository !== true) {
        const remoteName = yield* gitCore.resolvePrimaryRemoteName(cwd);
        yield* gitCore.fetchRemoteTrackingBranch({
          cwd,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        yield* gitCore.setBranchUpstream({
          cwd,
          branch: localBranch,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        return;
      }

      if (repositoryNameWithOwner.length === 0) {
        return;
      }

      const cloneUrls = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
        cwd,
        repository: repositoryNameWithOwner,
        ...pullRequestHostOptions(pullRequest.url),
      });
      const originRemoteUrl = yield* readRemoteUrl(cwd, "origin");
      const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
      const preferredRemoteName =
        pullRequest.headRepositoryOwnerLogin?.trim() ||
        repositoryNameWithOwner.split("/")[0]?.trim() ||
        "fork";
      const remoteName = yield* gitCore.ensureRemote({
        cwd,
        preferredName: preferredRemoteName,
        url: remoteUrl,
      });

      yield* gitCore.fetchRemoteTrackingBranch({
        cwd,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
      yield* gitCore.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
    },
  );

  const configurePullRequestHeadUpstream = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    configurePullRequestHeadUpstreamBase(cwd, pullRequest, localBranch).pipe(
      Effect.catch((error) =>
        Effect.logWarning("GitManager.configurePullRequestHeadUpstream failed", {
          cwd,
          localBranch,
          headBranch: pullRequest.headBranch,
          cause: error,
        }).pipe(Effect.asVoid),
      ),
    );

  // The kind comes from the provider, not the remote alone: an unrecognised remote can resolve
  // to a known host.
  const changeRequestHeadRef = Effect.fn("GitManager.changeRequestHeadRef")(function* (
    cwd: string,
    number: number,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const ref = sourceControlDefinitions.get(provider.kind).changeRequestHeadRef?.(number);
    if (ref === undefined) {
      return yield* new GitManagerError({
        operation: "changeRequestHeadRef",
        cwd,
        detail: "This host publishes no ref for a change request's head.",
      });
    }
    return ref;
  });

  const fetchChangeRequestHeadIntoBranch = Effect.fn("GitManager.fetchChangeRequestHeadIntoBranch")(
    function* (cwd: string, number: number, branch: string) {
      const ref = yield* changeRequestHeadRef(cwd, number);
      yield* gitCore.fetchRefIntoBranch({ cwd, ref, branch });
    },
  );

  const materializePullRequestHeadBranchBase = Effect.fn("materializePullRequestHeadBranch")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";

      if (repositoryNameWithOwner.length === 0) {
        yield* fetchChangeRequestHeadIntoBranch(cwd, pullRequest.number, localBranch).pipe(
          // Fall back to a branch fetch only for an open PR in the primary remote's repository.
          // A host can resolve a PR number from another repository, so verify the repository first.
          // Closed PR branches may have moved past the head recorded at closure.
          Effect.catch((cause) =>
            pullRequest.isCrossRepository === true || pullRequest.state !== "open"
              ? Effect.fail(cause)
              : Effect.gen(function* () {
                  const remoteName = yield* gitCore.resolvePrimaryRemoteName(cwd);
                  const remoteUrl = yield* readRemoteUrl(cwd, remoteName);
                  const pullRequestKey = pullRequestRepositoryKey(pullRequest.url);
                  if (
                    remoteUrl === null ||
                    pullRequestKey === null ||
                    sourceControlDefinitions.canonicalRepositoryKey(pullRequestKey) !==
                      sourceControlDefinitions.canonicalRepositoryKey(
                        sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl),
                      )
                  ) {
                    return yield* cause;
                  }
                  yield* gitCore.fetchRemoteBranch({
                    cwd,
                    remoteName,
                    remoteBranch: pullRequest.headBranch,
                    localBranch,
                  });
                }),
          ),
        );
        return;
      }

      const cloneUrls = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
        cwd,
        repository: repositoryNameWithOwner,
        ...pullRequestHostOptions(pullRequest.url),
      });
      const originRemoteUrl = yield* readRemoteUrl(cwd, "origin");
      const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
      const preferredRemoteName =
        pullRequest.headRepositoryOwnerLogin?.trim() ||
        repositoryNameWithOwner.split("/")[0]?.trim() ||
        "fork";
      const remoteName = yield* gitCore.ensureRemote({
        cwd,
        preferredName: preferredRemoteName,
        url: remoteUrl,
      });

      yield* gitCore.fetchRemoteBranch({
        cwd,
        remoteName,
        remoteBranch: pullRequest.headBranch,
        localBranch,
      });
      yield* gitCore.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
    },
  );

  const materializePullRequestHeadBranch = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    materializePullRequestHeadBranchBase(cwd, pullRequest, localBranch).pipe(
      Effect.catch((primaryCause) =>
        fetchChangeRequestHeadIntoBranch(cwd, pullRequest.number, localBranch).pipe(
          Effect.mapError(
            (fallbackCause) =>
              new GitPullRequestMaterializationError({
                cwd,
                pullRequestNumber: pullRequest.number,
                headRepository: resolveHeadRepositoryNameWithOwner(pullRequest),
                headBranch: pullRequest.headBranch,
                localBranch,
                cause: new AggregateError(
                  [primaryCause, fallbackCause],
                  `Repository-head and pull-request-ref fetches both failed for pull request #${pullRequest.number}.`,
                  { cause: primaryCause },
                ),
              }),
          ),
        ),
      ),
    );
  const tempDir = yield* Config.String("TMPDIR").pipe(
    Config.orElse(() => Config.String("TEMP")),
    Config.orElse(() => Config.String("TMP")),
    Config.withDefault("/tmp"),
  );
  const canonicalizeExistingPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  const normalizeStatusCacheKey = canonicalizeExistingPath;
  const nonRepositoryStatusDetails: GitVcsDriver.GitStatusDetails = {
    isRepo: false,
    hasOriginRemote: false,
    isDefaultBranch: false,
    branch: null,
    upstreamRef: null,
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
  };
  const readLocalStatus = Effect.fn("readLocalStatus")(function* (
    cwd: string,
    includeBranchChanges: boolean,
  ) {
    const details = yield* gitCore
      .statusDetailsLocal(cwd, { includeDivergence: false, includeBranchChanges })
      .pipe(
        Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(nonRepositoryStatusDetails)),
      );
    const hostingProvider = details.isRepo
      ? yield* resolveHostingProvider(cwd, details.branch)
      : null;

    return {
      isRepo: details.isRepo,
      ...(hostingProvider ? { sourceControlProvider: hostingProvider } : {}),
      hasPrimaryRemote: details.hasOriginRemote,
      isDefaultRef: details.isDefaultBranch,
      refName: details.branch,
      hasWorkingTreeChanges: details.hasWorkingTreeChanges,
      workingTree: details.workingTree,
      ...(details.branchChanges ? { branchChanges: details.branchChanges } : {}),
    } satisfies VcsStatusLocalResult;
  });
  const makeLocalStatusResultCache = (includeBranchChanges: boolean) =>
    Cache.makeWith((cwd: string) => readLocalStatus(cwd, includeBranchChanges), {
      capacity: STATUS_RESULT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
    });
  // Separate entries, so a read without totals is never served to a caller that shows them.
  const localStatusResultCache = yield* makeLocalStatusResultCache(true);
  const localStatusWithoutBranchChangesCache = yield* makeLocalStatusResultCache(false);
  const invalidateLocalStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) =>
        Effect.all([
          Cache.invalidate(localStatusResultCache, cacheKey),
          Cache.invalidate(localStatusWithoutBranchChangesCache, cacheKey),
        ]),
      ),
    );
  const prLookupEpochByCwd = new Map<string, number>();
  const prLookupEpoch = (cwd: string) => prLookupEpochByCwd.get(cwd) ?? 0;
  const bumpPrLookupEpoch = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.map((cacheKey) => {
        prLookupEpochByCwd.set(cacheKey, prLookupEpoch(cacheKey) + 1);
      }),
    );
  const prLookupCacheKey = (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      localBranchExists?: boolean;
      remoteName?: string | null;
    },
  ) =>
    [
      cwd,
      details.branch,
      details.upstreamRef ?? "",
      details.defaultBranch ?? "",
      details.localBranchExists === false ? "0" : "1",
      details.remoteName ?? "",
      String(prLookupEpoch(cwd)),
    ].join("\u0000");
  const prLookupFailureStreakByKey = new Map<string, number>();
  const nextPrLookupFailureTtl = (key: string) => {
    if (
      !prLookupFailureStreakByKey.has(key) &&
      prLookupFailureStreakByKey.size >= PR_LOOKUP_CACHE_CAPACITY
    ) {
      const oldestKey = prLookupFailureStreakByKey.keys().next().value;
      if (oldestKey !== undefined) {
        prLookupFailureStreakByKey.delete(oldestKey);
      }
    }
    const streak = (prLookupFailureStreakByKey.get(key) ?? 0) + 1;
    prLookupFailureStreakByKey.set(key, streak);
    return prLookupFailureTtl(streak);
  };
  const pullRequestStateChanges = yield* PubSub.sliding<ThreadPullRequestKey>(64);
  const lookupStates = new Map<
    string,
    { readonly state: PullRequestInfo["state"]; readonly isDraft: boolean }
  >();
  const noteLookupState = (pr: PullRequestInfo) =>
    Effect.suspend(() => {
      const parsed = sourceControlDefinitions.parseChangeRequestUrl(pr.url)?.link;
      if (parsed === undefined || parsed.number !== pr.number) return Effect.void;
      const key = normalizeThreadPullRequestKey(parsed);
      const id = threadPullRequestKeyOf(key);
      const previous = lookupStates.get(id);
      lookupStates.delete(id);
      if (lookupStates.size >= PR_LOOKUP_CACHE_CAPACITY) {
        const oldest = lookupStates.keys().next().value;
        if (oldest !== undefined) lookupStates.delete(oldest);
      }
      lookupStates.set(id, { state: pr.state, isDraft: pr.isDraft === true });
      return (previous?.state ?? "open") === pr.state &&
        (previous?.isDraft === true) === (pr.isDraft === true)
        ? Effect.void
        : PubSub.publish(pullRequestStateChanges, key);
    });
  const prLookupCache = yield* Cache.makeWith(
    (key: string) => {
      const [
        cwd = "",
        branch = "",
        upstreamRef = "",
        defaultBranch = "",
        branchExists = "1",
        remoteName = "",
      ] = key.split("\u0000");
      const details = {
        branch,
        upstreamRef: upstreamRef.length > 0 ? upstreamRef : null,
        defaultBranch: defaultBranch.length > 0 ? defaultBranch : null,
        localBranchExists: branchExists !== "0",
        ...(remoteName.length > 0 ? { remoteName } : {}),
      };
      return Effect.gen(function* () {
        const { headContext, lookup } = yield* resolveLookupHeadContext(cwd, details);
        if (!lookup) {
          return { latest: null, headContext };
        }
        if (
          details.localBranchExists &&
          (details.upstreamRef === null || headContext.remoteName === null) &&
          (yield* isUnpublishedBranch(cwd, headContext))
        ) {
          return { latest: null, headContext };
        }
        const latest = yield* findLatestPrForHeadContext(cwd, headContext, details.defaultBranch);
        if (latest !== null) yield* noteLookupState(latest);
        return { latest, headContext };
      });
    },
    {
      capacity: PR_LOOKUP_CACHE_CAPACITY,
      timeToLive: (exit, key) => {
        if (Exit.isSuccess(exit)) {
          prLookupFailureStreakByKey.delete(key);
          return exit.value.latest?.state === "open"
            ? PR_LOOKUP_CACHE_TTL
            : PR_LOOKUP_NO_OPEN_PR_CACHE_TTL;
        }
        return nextPrLookupFailureTtl(key);
      },
    },
  );
  const getPrLookup = (key: string) => detachStackFrame(Cache.get(prLookupCache, key));
  interface LastKnownPr {
    readonly pr: ReturnType<typeof toStatusPr> | null;
    readonly headSha: string | null;
    readonly upstreamRef: string | null;
    readonly headBranch: string;
    readonly remoteName: string | null;
    readonly headRemoteUrlKey: string | null;
  }
  const lastKnownPrByBranchKey = new Map<string, LastKnownPr>();
  const rememberLastKnownPr = (branchKey: string, entry: LastKnownPr) => {
    if (
      !lastKnownPrByBranchKey.has(branchKey) &&
      lastKnownPrByBranchKey.size >= PR_LOOKUP_CACHE_CAPACITY
    ) {
      const oldestKey = lastKnownPrByBranchKey.keys().next().value;
      if (oldestKey !== undefined) {
        lastKnownPrByBranchKey.delete(oldestKey);
      }
    }
    lastKnownPrByBranchKey.set(branchKey, entry);
  };
  const resolveLastKnownPr = (
    branchKey: string,
    current: Pick<LastKnownPr, "upstreamRef" | "headBranch" | "remoteName" | "headRemoteUrlKey">,
  ): LastKnownPr | null => {
    const lastKnown = lastKnownPrByBranchKey.get(branchKey);
    if (!lastKnown) return null;
    if (lastKnown.headBranch !== current.headBranch) {
      return null;
    }

    // Config read failures become null; require both remote URLs before treating a mismatch as real.
    if (lastKnown.headRemoteUrlKey !== null && current.headRemoteUrlKey !== null) {
      return lastKnown.headRemoteUrlKey === current.headRemoteUrlKey ? lastKnown : null;
    }

    if (
      lastKnown.upstreamRef !== null &&
      current.upstreamRef !== null &&
      lastKnown.remoteName !== null &&
      current.remoteName !== null
    ) {
      return lastKnown.remoteName === current.remoteName ? lastKnown : null;
    }
    return lastKnown;
  };
  const lookupStatusPr = Effect.fn("lookupStatusPr")(function* (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      isDefaultBranch: boolean;
    },
    refreshMissingPullRequest = false,
  ) {
    // Upstream changes must not orphan the same branch's fallback value.
    const branchKey = `${cwd}\u0000${details.branch}`;
    const cacheKey = prLookupCacheKey(cwd, details);
    if (refreshMissingPullRequest) {
      const cached = yield* Cache.getOption(prLookupCache, cacheKey).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(cached) && cached.value.latest === null) {
        yield* Cache.invalidate(prLookupCache, cacheKey);
      }
    }
    return yield* getPrLookup(cacheKey).pipe(
      Effect.map(({ latest, headContext }) => {
        if (!latest) return { pr: null, headSha: null, headContext };
        // Merged/closed matches are usually reverse-merge history, not the thread's PR context.
        if (details.isDefaultBranch && latest.state !== "open") {
          return { pr: null, headSha: null, headContext };
        }
        return { pr: toStatusPr(latest), headSha: latest.headSha ?? null, headContext };
      }),
      Effect.tap(({ pr, headSha, headContext }) =>
        Effect.sync(() =>
          rememberLastKnownPr(branchKey, {
            pr,
            headSha,
            upstreamRef: details.upstreamRef,
            headBranch: headContext.headBranch,
            remoteName: headContext.remoteName,
            headRemoteUrlKey: headContext.headRemoteUrlKey,
          }),
        ),
      ),
      Effect.map(({ pr, headSha }) => ({ pr, headSha })),
      Effect.catch((error) => {
        const fallback = lastKnownPrByBranchKey.get(branchKey)?.pr
          ? resolveLookupHeadContext(cwd, details).pipe(
              Effect.map(({ headContext }) =>
                resolveLastKnownPr(branchKey, {
                  upstreamRef: details.upstreamRef,
                  headBranch: headContext.headBranch,
                  remoteName: headContext.remoteName,
                  headRemoteUrlKey: headContext.headRemoteUrlKey,
                }),
              ),
            )
          : Effect.succeed(null);
        return Effect.logWarning("PR lookup failed.").pipe(
          Effect.annotateLogs({
            operation: "lookupStatusPr",
            cwd,
            branch: details.branch,
            errorTag:
              typeof error === "object" && error !== null && "_tag" in error
                ? String(error._tag)
                : typeof error,
            ...(isSourceControlProviderError(error)
              ? {
                  provider: error.provider,
                  providerOperation: error.operation,
                  ...(error.command === undefined ? {} : { providerCommand: error.command }),
                  errorDetail: error.detail,
                }
              : {}),
          }),
          Effect.andThen(fallback),
          Effect.map((lastKnown) => ({
            pr: lastKnown?.pr ?? null,
            headSha: lastKnown?.headSha ?? null,
          })),
        );
      }),
    );
  });
  const readRemoteStatus = Effect.fn("readRemoteStatus")(function* (
    cwd: string,
    options?: GitRemoteStatusOptions,
  ) {
    const details = yield* gitCore
      .statusDetailsRemote(cwd, options)
      .pipe(Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(null)));
    if (details === null || !details.isRepo) {
      return null;
    }

    yield* resolveHostingProvider(cwd, details.branch, true);
    const { pr, headSha } =
      details.branch !== null
        ? yield* lookupStatusPr(
            cwd,
            {
              branch: details.branch,
              upstreamRef: details.upstreamRef,
              defaultBranch: details.defaultBranch,
              isDefaultBranch: details.isDefaultBranch,
            },
            options?.refreshMissingPullRequest,
          )
        : { pr: null, headSha: null };
    // Squash and rebase merges land new commits, so HEAD never becomes reachable from the base.
    const shippedByMergedPr =
      pr?.state === "merged" &&
      headSha !== null &&
      (yield* Effect.gen(function* () {
        const defaultBranch =
          details.defaultBranch ??
          (yield* gitCore.resolvePrimaryRemoteName(cwd).pipe(
            Effect.flatMap((remoteName) => gitCore.resolveDefaultBranchName(cwd, remoteName)),
            Effect.orElseSucceed(() => null),
          ));
        const mergedIntoDefault =
          defaultBranch === null
            ? pr.baseRef === "main" || pr.baseRef === "master"
            : pr.baseRef === defaultBranch;
        if (!mergedIntoDefault) return false;
        return yield* gitCore.resolveCommit({ cwd, revision: "HEAD" }).pipe(
          Effect.map(({ commitSha }) => commitSha === headSha),
          Effect.orElseSucceed(() => false),
        );
      }));

    return {
      hasUpstream: details.hasUpstream,
      // A real upstream delta stays; only the no-upstream fallback counts against the base.
      aheadCount: shippedByMergedPr && !details.hasUpstream ? 0 : details.aheadCount,
      behindCount: details.behindCount,
      aheadOfDefaultCount: shippedByMergedPr ? 0 : details.aheadOfDefaultCount,
      pr,
    } satisfies VcsStatusRemoteResult;
  });
  const remoteStatusResultCache = yield* Cache.makeWith((cwd: string) => readRemoteStatus(cwd), {
    capacity: STATUS_RESULT_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
  });
  const invalidateRemoteStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) => Cache.invalidate(remoteStatusResultCache, cacheKey)),
    );

  const readConfigValueNullable = (cwd: string, key: string) =>
    gitCore.readConfigValue(cwd, key).pipe(Effect.orElseSucceed(() => null));
  const readRemoteUrlNullable = (cwd: string, remoteName: string) =>
    readRemoteUrl(cwd, remoteName).pipe(Effect.orElseSucceed(() => null));

  // Whether the remote's host creates change requests in this remote's repository. A host's tools
  // can let configuration, such as gh's default repository, name another one.
  const targetsRemote = Effect.fn("targetsRemote")(function* (
    cwd: string,
    remoteName: string,
    remote: { readonly remoteUrl: string | null; readonly repositoryNameWithOwner: string | null },
  ) {
    const provider =
      remote.remoteUrl === null ? null : sourceControlDefinitions.recognizeRemote(remote.remoteUrl);
    if (remote.remoteUrl === null || provider === null) return true;
    const context = { provider, remoteName, remoteUrl: remote.remoteUrl };
    const handle = yield* sourceControlProviders
      .resolveHandle({ cwd, context })
      .pipe(Effect.orElseSucceed(() => null));
    const createsChangeRequestsIn = handle?.provider.createsChangeRequestsIn;
    if (createsChangeRequestsIn === undefined) return true;
    return yield* createsChangeRequestsIn({
      cwd,
      context: handle?.context ?? context,
      repository: remote.repositoryNameWithOwner,
    });
  });

  const knownHostingProviders = new Map<
    string,
    NonNullable<ReturnType<typeof sourceControlDefinitions.recognizeRemote>>
  >();
  const resolveHostingProvider = Effect.fn("resolveHostingProvider")(function* (
    cwd: string,
    branch: string | null,
    remote = false,
  ) {
    const preferredRemoteName =
      branch === null
        ? "origin"
        : ((yield* readConfigValueNullable(cwd, `branch.${branch}.remote`)) ?? "origin");
    const remoteUrl =
      (yield* readRemoteUrlNullable(cwd, preferredRemoteName)) ??
      (yield* readRemoteUrlNullable(cwd, "origin"));

    const provider = remoteUrl ? sourceControlDefinitions.recognizeRemote(remoteUrl) : null;
    if (!remoteUrl || provider?.kind !== "unknown") return provider;
    if (!remote) return knownHostingProviders.get(remoteUrl) ?? provider;
    const handle = yield* sourceControlProviders
      .resolveHandle({
        cwd,
        context: { provider, remoteName: preferredRemoteName, remoteUrl },
      })
      .pipe(Effect.orElseSucceed(() => null));
    const resolved = handle?.context?.provider ?? provider;
    if (knownHostingProviders.size >= STATUS_RESULT_CACHE_CAPACITY) {
      const oldest = knownHostingProviders.keys().next().value;
      if (oldest !== undefined) knownHostingProviders.delete(oldest);
    }
    knownHostingProviders.set(remoteUrl, resolved);
    return resolved;
  });

  const resolveRemoteRepositoryContext = Effect.fn("resolveRemoteRepositoryContext")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    if (!remoteName) {
      return {
        remoteUrl: null,
        remoteUrlKey: null,
        repositoryNameWithOwner: null,
        ownerLogin: null,
      };
    }

    const remoteUrl = yield* readRemoteUrlNullable(cwd, remoteName);
    let repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl);
    if (
      remoteUrl !== null &&
      /^https?:\/\//iu.test(remoteUrl) &&
      (repositoryNameWithOwner?.split("/").length ?? 0) > 2
    ) {
      const kind = sourceControlDefinitions.recognizeRemote(remoteUrl)?.kind;
      const provider =
        kind === undefined
          ? undefined
          : yield* (
              kind === "unknown" ? sourceControlProvider(cwd) : sourceControlProviders.get(kind)
            ).pipe(Effect.orElseSucceed(() => undefined));
      repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl, provider);
    }
    return {
      remoteUrl,
      remoteUrlKey: remoteUrl ? sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) : null,
      repositoryNameWithOwner,
      ownerLogin: parseRepositoryOwnerLogin(repositoryNameWithOwner),
    };
  });

  const resolveHeadAndOriginContexts = (cwd: string, remoteName: string | null) =>
    remoteName === "origin"
      ? resolveRemoteRepositoryContext(cwd, "origin").pipe(
          Effect.map((origin) => [origin, origin] as const),
        )
      : Effect.all(
          [
            resolveRemoteRepositoryContext(cwd, remoteName),
            resolveRemoteRepositoryContext(cwd, "origin"),
          ],
          { concurrency: "unbounded" },
        );

  const resolveBranchHeadContext = Effect.fn("resolveBranchHeadContext")(function* (
    cwd: string,
    details: { branch: string; upstreamRef: string | null; remoteName?: string },
  ) {
    const branchRemote =
      details.remoteName ??
      (yield* readConfigValueNullable(cwd, `branch.${details.branch}.remote`));
    const remoteName = publishedRemoteName(branchRemote);
    const headBranchFromUpstream =
      details.upstreamRef && branchRemote !== "."
        ? extractBranchNameFromRemoteRef(details.upstreamRef, { remoteName })
        : "";
    const headBranch = headBranchFromUpstream.length > 0 ? headBranchFromUpstream : details.branch;
    const shouldProbeLocalBranchSelector =
      headBranchFromUpstream.length === 0 || headBranch === details.branch;

    const [remoteRepository, originRepository] = yield* resolveHeadAndOriginContexts(
      cwd,
      remoteName,
    );

    // With no origin to compare against, the only remote is the repository change requests
    // are created in unless the host's own configuration names another, so a branch on it is
    // not a fork. With several remotes, or with that other target, it may still be a fork.
    const isOnlyRemote =
      remoteName !== null &&
      remoteName !== "origin" &&
      originRepository.remoteUrlKey === null &&
      (yield* gitCore
        .execute({
          operation: "GitManager.resolveBranchHeadContext.remotes",
          cwd,
          args: ["remote"],
          timeoutMs: 5_000,
        })
        .pipe(
          Effect.map(
            (result) => result.stdout.split("\n").filter((name) => name.trim().length > 0).length,
          ),
          Effect.orElseSucceed(() => 0),
        )) === 1 &&
      (yield* targetsRemote(cwd, remoteName, remoteRepository));
    const isForeignRemote = remoteName !== null && remoteName !== "origin" && !isOnlyRemote;

    const isCrossRepository =
      (remoteRepository.repositoryNameWithOwner !== null &&
      originRepository.repositoryNameWithOwner !== null
        ? remoteRepository.repositoryNameWithOwner.toLowerCase() !==
          originRepository.repositoryNameWithOwner.toLowerCase()
        : isForeignRemote && remoteRepository.repositoryNameWithOwner !== null) ||
      // A fork as origin, with the host targeting another remote such as upstream.
      (remoteName !== null &&
        !isOnlyRemote &&
        remoteRepository.repositoryNameWithOwner !== null &&
        !(yield* targetsRemote(cwd, remoteName, remoteRepository)));

    const ownerHeadSelector =
      remoteRepository.ownerLogin && headBranch.length > 0
        ? `${remoteRepository.ownerLogin}:${headBranch}`
        : null;
    const remoteAliasHeadSelector =
      remoteName && headBranch.length > 0 ? `${remoteName}:${headBranch}` : null;
    const shouldProbeRemoteOwnedSelectors = isCrossRepository || isForeignRemote;

    const headSelectors: string[] = [];
    if (isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }
    if (shouldProbeLocalBranchSelector) {
      appendUnique(headSelectors, details.branch);
    }
    appendUnique(headSelectors, headBranch !== details.branch ? headBranch : null);
    if (!isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }

    return {
      localBranch: details.branch,
      headBranch,
      headSelectors,
      preferredHeadSelector:
        ownerHeadSelector && isCrossRepository ? ownerHeadSelector : headBranch,
      remoteName,
      headRemoteUrlKey:
        remoteRepository.remoteUrlKey ??
        (remoteName === null ? originRepository.remoteUrlKey : null),
      targetRemoteUrlKey: originRepository.remoteUrlKey,
      headRepositoryNameWithOwner: remoteRepository.repositoryNameWithOwner,
      headRepositoryOwnerLogin: remoteRepository.ownerLogin,
      isCrossRepository,
    } satisfies BranchHeadContext;
  });

  // Remote names can contain slashes; match refs literally.
  const findRemoteTrackingRemote = Effect.fn("findRemoteTrackingRemote")(function* (
    cwd: string,
    branch: string,
    preferredRemoteName: string | null,
  ) {
    if (branch.length === 0) return null;
    return yield* Effect.gen(function* () {
      const remoteNames = (yield* gitCore.execute({
        operation: "GitManager.findRemoteTrackingRemote.remotes",
        cwd,
        args: ["remote"],
        timeoutMs: 5_000,
      })).stdout
        .split("\n")
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
      if (remoteNames.length === 0) return null;
      const refs = new Set(
        (yield* gitCore.execute({
          operation: "GitManager.findRemoteTrackingRemote.refs",
          cwd,
          args: [
            "for-each-ref",
            "--format=%(refname)",
            ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
          ],
          timeoutMs: 5_000,
        })).stdout
          .split("\n")
          .map((ref) => ref.trim())
          .filter((ref) => ref.length > 0),
      );
      const matching = remoteNames.filter((name) => refs.has(`refs/remotes/${name}/${branch}`));
      if (preferredRemoteName !== null && matching.includes(preferredRemoteName)) {
        return preferredRemoteName;
      }
      if (matching.includes("origin")) return "origin";
      return matching[0] ?? null;
    });
  });

  const findPublishedBranchRemote = Effect.fn("findPublishedBranchRemote")(function* (
    cwd: string,
    branch: string,
  ) {
    const localRef = `refs/heads/${branch}`;
    const remoteNames = (yield* gitCore.execute({
      operation: "GitManager.findPublishedBranchRemote.remotes",
      cwd,
      args: ["remote"],
      timeoutMs: 5_000,
    })).stdout
      .split("\n")
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    if (remoteNames.length === 0) return null;

    const refs = yield* gitCore.execute({
      operation: "GitManager.findPublishedBranchRemote",
      cwd,
      args: [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)",
        localRef,
        ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
      ],
      timeoutMs: 5_000,
    });
    const oidByRef = new Map(
      refs.stdout
        .split("\n")
        .map((line) => line.trim().split("\u0000"))
        .filter((entry): entry is [string, string] => entry.length === 2),
    );
    const localOid = oidByRef.get(localRef);
    if (!localOid) return null;

    const remoteRefs = remoteNames.flatMap((name) => {
      const oid = oidByRef.get(`refs/remotes/${name}/${branch}`);
      return oid ? [{ name, oid }] : [];
    });
    const exactRemotes = remoteRefs.filter((remote) => remote.oid === localOid);
    if (exactRemotes.length > 1) return null;
    let remoteName = exactRemotes[0]?.name;
    if (remoteName === undefined) {
      const ancestorRemotes = yield* Effect.forEach(
        remoteRefs,
        (remote) =>
          gitCore
            .execute({
              operation: "GitManager.findPublishedBranchRemote.ancestor",
              cwd,
              args: ["merge-base", "--is-ancestor", remote.oid, localOid],
              allowNonZeroExit: true,
              timeoutMs: 5_000,
            })
            .pipe(
              Effect.flatMap((result) => {
                // Exit 1 means non-ancestor; other failures must reject inference rather than pick another fork.
                if (result.exitCode === 0) return Effect.succeed(remote.name);
                if (result.exitCode === 1) return Effect.succeed(null);
                return new GitCommandError({
                  operation: "GitManager.findPublishedBranchRemote.ancestor",
                  command: "git merge-base --is-ancestor",
                  cwd,
                  exitCode: result.exitCode,
                  detail: "Ancestry probe failed; rejecting ancestry inference.",
                });
              }),
            ),
        { concurrency: "unbounded" },
      );
      const matches = ancestorRemotes.filter((name) => name !== null);
      if (matches.length !== 1) return null;
      remoteName = matches[0];
    }
    if (remoteName === undefined) return null;
    const remoteUrl = yield* readRemoteUrlNullable(cwd, remoteName);
    return remoteUrl === null ? null : remoteName;
  });

  // worktree add can set the branch's base as upstream; that is not its published PR head.
  const resolveLookupHeadContext = Effect.fn("resolveLookupHeadContext")(function* (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      remoteName?: string;
    },
  ) {
    const headContext = yield* resolveBranchHeadContext(cwd, details);
    if (details.upstreamRef === null) {
      const remoteName = yield* findPublishedBranchRemote(cwd, details.branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (remoteName !== null && remoteName !== headContext.remoteName) {
        return {
          headContext: yield* resolveBranchHeadContext(cwd, { ...details, remoteName }),
          lookup: true,
        };
      }
    }
    // A fork's default branch can be a PR head. When that fork is origin it is also where new
    // branches start, so only a branch made for a pull request takes it as its head.
    const tracksForkHead =
      headContext.isCrossRepository &&
      (headContext.remoteName !== "origin" || isPullRequestWorktreeLocalBranchName(details.branch));
    if (headContext.headBranch === details.branch || tracksForkHead) {
      return { headContext, lookup: true };
    }
    const upstreamHeadIsBase =
      headContext.headBranch === details.defaultBranch ||
      (details.defaultBranch === null &&
        (headContext.headBranch === "main" || headContext.headBranch === "master")) ||
      headContext.headBranch ===
        (yield* gitCore.readBranchBase(cwd, details.branch).pipe(Effect.orElseSucceed(() => null)));
    if (!upstreamHeadIsBase) {
      return { headContext, lookup: true };
    }
    const remoteName = yield* findRemoteTrackingRemote(
      cwd,
      details.branch,
      headContext.remoteName,
    ).pipe(Effect.orElseSucceed(() => null));
    if (remoteName === null) {
      return { headContext, lookup: false };
    }
    const ownNameContext = yield* resolveBranchHeadContext(cwd, {
      branch: details.branch,
      upstreamRef: null,
      remoteName,
    });
    return { headContext: ownNameContext, lookup: true };
  });

  const isUnpublishedBranch = Effect.fn("isUnpublishedBranch")(function* (
    cwd: string,
    headContext: Pick<BranchHeadContext, "headBranch" | "localBranch">,
  ) {
    if (headContext.headBranch.length === 0) {
      return false;
    }
    const matchesRef = (pattern: string) =>
      gitCore
        .execute({
          operation: "GitManager.isUnpublishedBranch",
          cwd,
          args: ["for-each-ref", "--count=1", "--format=%(refname)", pattern],
          timeoutMs: 5_000,
        })
        .pipe(Effect.map((result) => result.stdout.trim().length > 0));

    return yield* Effect.gen(function* () {
      const [configuredRemote, configuredMerge] = yield* Effect.all(
        [
          gitCore.readConfigValue(cwd, `branch.${headContext.localBranch}.remote`),
          gitCore.readConfigValue(cwd, `branch.${headContext.localBranch}.merge`),
        ],
        { concurrency: "unbounded" },
      );
      if (configuredRemote !== null && configuredRemote !== "." && configuredMerge !== null) {
        return false;
      }

      const [tracksAnyRemote, trackedRemote] = yield* Effect.all(
        [matchesRef("refs/remotes"), findRemoteTrackingRemote(cwd, headContext.headBranch, null)],
        { concurrency: "unbounded" },
      );
      return tracksAnyRemote && trackedRemote === null;
    }).pipe(Effect.orElseSucceed(() => false));
  });

  const findOpenPr = Effect.fn("findOpenPr")(function* (
    cwd: string,
    headContext: Pick<
      BranchHeadContext,
      | "headBranch"
      | "headSelectors"
      | "headRepositoryNameWithOwner"
      | "headRepositoryOwnerLogin"
      | "isCrossRepository"
    >,
    ownerHeadSelector?: string,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const probe = headBranchProbe(provider, headContext.headSelectors, "open", ownerHeadSelector);
    for (const headSelector of probe.headSelectors) {
      const pullRequests = yield* provider.listChangeRequests({
        cwd,
        headSelector,
        state: "open",
        limit: probe.limit,
      });
      const normalizedPullRequests = pullRequests.map(toPullRequestInfo);

      const firstPullRequest = normalizedPullRequests.find(
        (pullRequest) =>
          pullRequest.state === "open" && matchesBranchHeadContext(pullRequest, headContext),
      );
      if (firstPullRequest) {
        return {
          ...firstPullRequest,
          state: "open",
          updatedAt: Option.none(),
        } satisfies PullRequestInfo;
      }
    }

    return null;
  });

  const findLatestPrForHeadContext = Effect.fn("findLatestPrForHeadContext")(function* (
    cwd: string,
    headContext: BranchHeadContext,
    defaultBranch: string | null,
  ) {
    const provider = yield* sourceControlProviderForStatus(cwd);
    if (provider === null) {
      return null;
    }
    const parsedByNumber = new Map<number, PullRequestInfo>();

    const probe = headBranchProbe(
      provider,
      headContext.headSelectors,
      "all",
      headContext.headBranch === defaultBranch && headContext.headRepositoryOwnerLogin
        ? `${headContext.headRepositoryOwnerLogin}:${defaultBranch}`
        : undefined,
    );
    let pageWasFull = false;
    for (const headSelector of probe.headSelectors) {
      const pullRequests = yield* provider.listChangeRequests({
        cwd,
        headSelector,
        state: "all",
        limit: probe.limit,
      });
      pageWasFull ||= pullRequests.length >= probe.limit;

      for (const pr of pullRequests.map(toPullRequestInfo)) {
        if (!matchesBranchHeadContext(pr, headContext)) {
          continue;
        }
        parsedByNumber.set(pr.number, pr);
      }
    }

    const parsed = Arr.sort(parsedByNumber.values(), pullRequestUpdatedAtDescOrder);

    const latestOpenPr = parsed.find((pr) => pr.state === "open");
    if (latestOpenPr) {
      return latestOpenPr;
    }
    // Forks reusing the head name can fill the page before the branch's own open PR.
    if (pageWasFull) {
      const openPr = yield* findOpenPr(
        cwd,
        headContext,
        headContext.headRepositoryOwnerLogin
          ? `${headContext.headRepositoryOwnerLogin}:${headContext.headBranch}`
          : undefined,
      );
      if (openPr) return openPr;
    }
    return parsed[0] ?? null;
  });
  const buildCompletionToast = Effect.fn("buildCompletionToast")(function* (
    cwd: string,
    result: GitActionCompletionResult,
  ) {
    const terms =
      result.action === "commit" || result.action === "create_branch"
        ? UNKNOWN_SOURCE_CONTROL_CLIENT.changeRequest
        : yield* changeRequestTermsFor(cwd);
    const summary = summarizeGitActionResult(result, terms);
    let latestOpenPr: PullRequestInfo | null = null;
    let currentBranchIsDefault = false;
    let finalBranchContext: {
      branch: string;
      upstreamRef: string | null;
      hasUpstream: boolean;
    } | null = null;

    const finalStatus =
      result.action === "commit"
        ? null
        : yield* gitCore.statusDetails(cwd).pipe(Effect.orElseSucceed(() => null));
    if (finalStatus?.branch) {
      finalBranchContext = {
        branch: finalStatus.branch,
        upstreamRef: finalStatus.upstreamRef,
        hasUpstream: finalStatus.hasUpstream,
      };
      currentBranchIsDefault = finalStatus.isDefaultBranch;
    }

    const explicitResultPr =
      (result.pr.status === "created" || result.pr.status === "opened_existing") && result.pr.url
        ? {
            url: result.pr.url,
            state: "open" as const,
          }
        : null;
    const shouldLookupExistingOpenPr =
      (result.action === "commit_push" || result.action === "push") &&
      result.push.status === "pushed" &&
      result.branch.status !== "created" &&
      !currentBranchIsDefault &&
      explicitResultPr === null &&
      finalBranchContext?.hasUpstream === true;

    if (shouldLookupExistingOpenPr && finalBranchContext) {
      latestOpenPr = yield* resolveBranchHeadContext(cwd, {
        branch: finalBranchContext.branch,
        upstreamRef: finalBranchContext.upstreamRef,
      }).pipe(
        Effect.flatMap((headContext) => findOpenPr(cwd, headContext)),
        Effect.orElseSucceed(() => null),
      );
    }

    const openPr = latestOpenPr ?? explicitResultPr;

    const cta =
      result.action === "commit" && result.commit.status === "created"
        ? {
            kind: "run_action" as const,
            label: "Push",
            action: { kind: "push" as const },
          }
        : (result.action === "push" ||
              result.action === "create_pr" ||
              result.action === "commit_push" ||
              result.action === "commit_push_pr") &&
            openPr?.url &&
            (!currentBranchIsDefault ||
              result.pr.status === "created" ||
              result.pr.status === "opened_existing")
          ? {
              kind: "open_pr" as const,
              label: `View ${terms.shortLabel}`,
              url: openPr.url,
            }
          : (result.action === "push" || result.action === "commit_push") &&
              result.push.status === "pushed" &&
              finalStatus !== null &&
              !currentBranchIsDefault
            ? {
                kind: "run_action" as const,
                label: `Create ${terms.shortLabel}`,
                action: { kind: "create_pr" as const },
              }
            : {
                kind: "none" as const,
              };

    return {
      ...summary,
      cta,
    };
  });

  const resolveStackedBaseBranch = Effect.fn("resolveStackedBaseBranch")(function* (
    cwd: string,
    branch: string,
    targetBranch: string,
  ) {
    const remoteName = yield* gitCore.resolvePrimaryRemoteName(cwd);
    if (!(yield* gitCore.remoteBranchExists({ cwd, remoteName, refName: targetBranch }))) {
      return null;
    }
    const prefix = `refs/remotes/${remoteName}/`;
    const refs = yield* gitCore.execute({
      operation: "GitManager.resolveStackedBaseBranch.refs",
      cwd,
      args: [
        "for-each-ref",
        `--merged=refs/heads/${branch}`,
        `--no-merged=${prefix}${targetBranch}`,
        "--format=%(refname)%09%(objectname)%09%(symref)",
        prefix,
      ],
    });
    const branchesByCommit = new Map<string, string[]>();
    for (const line of refs.stdout.trim().split("\n")) {
      const [refName, commit, symbolicRef] = line.split("\t");
      if (!refName?.startsWith(prefix) || !commit || symbolicRef) continue;
      const candidate = refName.slice(prefix.length);
      if (candidate === branch) continue;
      const branches = branchesByCommit.get(commit) ?? [];
      branches.push(candidate);
      branchesByCommit.set(commit, branches);
    }
    // Only unmerged stack layers are candidates, keeping old merged branches out of host lookups.
    const candidates = yield* Effect.forEach(
      branchesByCommit,
      Effect.fnUntraced(function* ([commit, branches]) {
        const distance = yield* gitCore.execute({
          operation: "GitManager.resolveStackedBaseBranch.distance",
          cwd,
          args: ["rev-list", "--count", `${commit}..refs/heads/${branch}`],
        });
        return { branches, distance: Number(distance.stdout.trim()) };
      }),
      { concurrency: 4 },
    );
    const repository = yield* resolveRemoteRepositoryContext(cwd, remoteName);
    let match: { branch: string; distance: number } | null = null;
    for (const candidate of candidates.sort((a, b) => a.distance - b.distance)) {
      if (candidate.distance === 0) continue;
      if (match && candidate.distance > match.distance) break;
      for (const candidateBranch of candidate.branches) {
        const pullRequest = yield* findOpenPr(cwd, {
          headBranch: candidateBranch,
          headSelectors: [candidateBranch],
          headRepositoryNameWithOwner: repository.repositoryNameWithOwner,
          headRepositoryOwnerLogin: repository.ownerLogin,
          isCrossRepository: false,
        });
        if (!pullRequest || pullRequest.isCrossRepository === true) continue;
        if (match) {
          return yield* new GitManagerError({
            operation: "resolveStackedBaseBranch",
            cwd,
            detail:
              "Several ancestor branches have open change requests at the same distance. Set this branch's gh-merge-base to choose its target.",
          });
        }
        match = { branch: candidateBranch, distance: candidate.distance };
      }
    }
    return match?.branch ?? null;
  });

  const resolvePrBase = Effect.fn("resolvePrBase")(function* (
    cwd: string,
    branch: string,
    upstreamRef: string | null,
    headContext: Pick<BranchHeadContext, "isCrossRepository" | "remoteName">,
  ) {
    const configuredRef = yield* gitCore.readConfigValue(cwd, `branch.${branch}.t3-merge-base-ref`);
    if (configuredRef?.startsWith("refs/heads/") || configuredRef?.startsWith("refs/remotes/")) {
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configuredRef);
      if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredRef };
    }

    const configured = yield* gitCore.readBranchBase(cwd, branch);
    if (configured) {
      const localRef = configured.startsWith("refs/") ? configured : `refs/heads/${configured}`;
      const localBranch = yield* gitCore.resolveBranchName(cwd, localRef);
      if (localBranch) {
        const shadowsRemote =
          configured.includes("/") &&
          !configured.startsWith("refs/") &&
          (yield* gitCore.resolveBranchName(cwd, `refs/remotes/${configured}`)) !== null;
        return {
          baseBranch: localBranch,
          baseRef: configured.startsWith("refs/") || shadowsRemote ? localRef : localBranch,
        };
      }
      if (configured.includes("/") && !configured.startsWith("refs/")) {
        const remoteRef = `refs/remotes/${configured}`;
        const remoteBranch = yield* gitCore.resolveBranchName(cwd, remoteRef);
        if (remoteBranch) return { baseBranch: remoteBranch, baseRef: remoteRef };
      }
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configured);
      if (configuredBranch) return { baseBranch: configuredBranch, baseRef: configuredBranch };
    }

    if (upstreamRef && !headContext.isCrossRepository) {
      const upstreamBranch = extractBranchNameFromRemoteRef(upstreamRef, {
        remoteName: headContext.remoteName,
      });
      if (upstreamBranch.length > 0 && upstreamBranch !== branch) {
        return { baseBranch: upstreamBranch, baseRef: upstreamBranch };
      }
    }

    const defaultFromProvider = yield* sourceControlProvider(cwd).pipe(
      Effect.flatMap((provider) => provider.getDefaultBranch({ cwd })),
      Effect.orElseSucceed(() => null),
    );
    const defaultBranch =
      defaultFromProvider ??
      (yield* gitCore.resolvePrimaryRemoteName(cwd).pipe(
        Effect.flatMap((remoteName) => gitCore.resolveDefaultBranchName(cwd, remoteName)),
        Effect.orElseSucceed(() => null),
      )) ??
      "main";
    const stacked = (yield* resolveStackedBaseBranch(cwd, branch, defaultBranch)) ?? defaultBranch;
    return { baseBranch: stacked, baseRef: stacked };
  });

  const resolveBaseRangeRef = Effect.fn("resolveBaseRangeRef")(function* (
    cwd: string,
    baseBranch: string,
  ) {
    if (baseBranch.startsWith("refs/")) return baseBranch;
    const remoteName = yield* gitCore
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    if (!remoteName) return baseBranch;

    return yield* gitCore
      .resolveRemoteTrackingCommit({
        cwd,
        refName: baseBranch,
        fallbackRemoteName: remoteName,
      })
      .pipe(
        Effect.map((resolved) => resolved.commitSha),
        Effect.orElseSucceed(() => baseBranch),
      );
  });

  const resolveCommitAndBranchSuggestion = Effect.fn("resolveCommitAndBranchSuggestion")(
    function* (input: {
      cwd: string;
      writerCwd?: string;
      branch: string | null;
      commitMessage?: string;
      includeBranch?: boolean;
      filePaths?: readonly string[];
      context?: { readonly stagedSummary: string; readonly stagedPatch: string };
      settings: SourceControlTextGenerationSettings;
    }) {
      const customCommit = parseCustomCommitMessage(input.commitMessage ?? "");
      const context =
        input.context ??
        (yield* gitCore.prepareCommitContext(input.cwd, input.filePaths, {
          includePatch: customCommit === null || input.includeBranch === true,
        }));
      if (!context) {
        return null;
      }

      if (customCommit && !input.includeBranch) {
        return {
          subject: customCommit.subject,
          body: customCommit.body,
          commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
        };
      }

      const stylePolicy = yield* resolveStylePolicy(input.cwd, input.settings);
      const repositoryCommitInstructions = yield* readRepositoryInstructions(
        input.cwd,
        ".t3code/commit-message.md",
      );
      const policy = repositoryCommitInstructions
        ? {
            ...stylePolicy,
            commitInstructions: [stylePolicy.commitInstructions, repositoryCommitInstructions]
              .filter((instructions): instructions is string => Boolean(instructions))
              .join("\n\n"),
          }
        : stylePolicy;

      const generated = yield* textGeneration
        .generateCommitMessage({
          cwd: input.writerCwd ?? input.cwd,
          branch: input.branch,
          stagedSummary: limitContext(context.stagedSummary, 8_000),
          stagedPatch: limitContext(context.stagedPatch, 50_000),
          ...(input.includeBranch ? { includeBranch: true } : {}),
          ...(policy ? { policy } : {}),
          modelSelection: input.settings.modelSelection,
          projectId: input.settings.projectId,
        })
        .pipe(
          Effect.map((result) =>
            sanitizeCommitMessage(result, policy?.kind === "conventional_commits"),
          ),
        );

      const commit = customCommit ?? generated;
      return {
        subject: commit.subject,
        body: commit.body,
        ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
        commitMessage: formatCommitMessage(commit.subject, commit.body),
      };
    },
  );

  const runCommitStep = Effect.fn("runCommitStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    action: "commit" | "commit_push" | "commit_push_pr",
    branch: string | null,
    commitMessage?: string,
    preResolvedSuggestion?: CommitAndBranchSuggestion,
    filePaths?: readonly string[],
    progressReporter?: GitActionProgressReporter,
    actionId?: string,
    commitLabel = "Committing...",
    stageChanges = true,
  ) {
    const emit = (event: GitActionProgressPayload) =>
      progressReporter && actionId
        ? progressReporter.publish({
            actionId,
            cwd,
            action,
            ...event,
          } as GitActionProgressEvent)
        : Effect.void;

    let suggestion: CommitAndBranchSuggestion | null | undefined = preResolvedSuggestion;
    if (!suggestion) {
      const needsGeneration = !commitMessage?.trim();
      if (needsGeneration) {
        yield* emit({
          kind: "phase_started",
          phase: "commit",
          label: "Generating commit message...",
        });
      }
      suggestion = yield* resolveCommitAndBranchSuggestion({
        cwd,
        branch,
        ...(commitMessage ? { commitMessage } : {}),
        ...(filePaths ? { filePaths } : {}),
        settings,
      });
    }
    if (!suggestion) {
      return { status: "skipped_no_changes" as const };
    }

    yield* emit({
      kind: "phase_started",
      phase: "commit",
      label: commitLabel,
    });

    let currentHookName: string | null = null;
    const commitProgress =
      progressReporter && actionId
        ? {
            onOutputLine: ({ stream, text }: { stream: "stdout" | "stderr"; text: string }) => {
              const sanitized = sanitizeProgressText(text);
              if (!sanitized) {
                return Effect.void;
              }
              return emit({
                kind: "hook_output",
                hookName: currentHookName,
                stream,
                text: sanitized,
              });
            },
            onHookStarted: (hookName: string) => {
              currentHookName = hookName;
              return emit({
                kind: "hook_started",
                hookName,
              });
            },
            onHookFinished: ({
              hookName,
              exitCode,
              durationMs,
            }: {
              hookName: string;
              exitCode: number | null;
              durationMs: number | null;
            }) => {
              if (currentHookName === hookName) {
                currentHookName = null;
              }
              return emit({
                kind: "hook_finished",
                hookName,
                exitCode,
                durationMs,
              });
            },
          }
        : null;
    const { commitSha } = yield* gitCore.commit(cwd, suggestion.subject, suggestion.body, {
      ...(stageChanges ? { stage: filePaths ? { filePaths } : {} } : {}),
      ...(commitProgress ? { progress: commitProgress } : {}),
    });
    if (currentHookName !== null) {
      yield* emit({
        kind: "hook_finished",
        hookName: currentHookName,
        exitCode: 0,
        durationMs: null,
      });
      currentHookName = null;
    }
    return {
      status: "created" as const,
      commitSha,
      subject: suggestion.subject,
      commitCount: 1,
    };
  });

  const ensurePrHeadIsNotBase = Effect.fn("ensurePrHeadIsNotBase")(function* (
    cwd: string,
    status: { branch: string; upstreamRef: string | null; hasUpstream: boolean },
    changeRequestLabel: string,
    stackParent?: string,
  ) {
    const target = yield* gitCore.resolvePushTarget(cwd, status);
    if (!target) return;
    const headContext = yield* resolveBranchHeadContext(cwd, {
      branch: status.branch,
      upstreamRef: `${target.remoteName}/${target.branchName}`,
      remoteName: target.remoteName,
    });
    if (headContext.isCrossRepository) return;
    const baseBranch =
      stackParent ??
      (yield* resolvePrBase(cwd, status.branch, status.upstreamRef, headContext)).baseBranch;
    if (baseBranch !== target.branchName) return;
    if (yield* findOpenPr(cwd, headContext)) return;
    return yield* new GitManagerError({
      operation: "runStackedAction",
      cwd,
      detail: `${baseBranch} is the base branch. Check out a feature branch to create ${changeRequestLabel}.`,
    });
  });

  const performCommitWorkflow = Effect.fn("GitManager.performCommitWorkflow")(
    function* (
      request: Pick<
        GitStartCommitWorkflowInput,
        "cwd" | "expectedBranch" | "scope" | "instructions"
      >,
      settings: SourceControlTextGenerationSettings,
    ) {
      const stylePolicy = yield* resolveStylePolicy(request.cwd, settings);
      const repositoryInstructions = yield* readRepositoryInstructions(
        request.cwd,
        ".t3code/commit-message.md",
      );
      const policy = {
        ...stylePolicy,
        commitInstructions: [
          stylePolicy.commitInstructions,
          repositoryInstructions,
          request.instructions,
        ]
          .filter(Boolean)
          .join("\n\n"),
      };
      let branchHistory: Parameters<
        ProviderTextGeneration["generateCommitPlan"]
      >[0]["branchHistory"];
      if (request.scope.type === "working_tree" && request.expectedBranch) {
        const head = yield* gitCore.execute({
          cwd: request.cwd,
          operation: "GitManager.commitHistory.head",
          args: ["rev-parse", "--verify", "HEAD"],
          allowNonZeroExit: true,
        });
        if (head.exitCode === 0) {
          branchHistory = yield* resolveRewriteableCommitObjects(request.cwd).pipe(
            Effect.flatMap((resolved) =>
              Effect.forEach(
                resolved.commits.filter(
                  (commit) =>
                    commit.parentShas.length === 1 &&
                    !/^(?:fixup|squash|amend)!/.test(commit.message),
                ),
                (commit) =>
                  listCommitFiles(request.cwd, commit).pipe(
                    Effect.map((files) => {
                      const message = parseCustomCommitMessage(commit.message);
                      return {
                        sha: commit.sha,
                        subject: message?.subject ?? "",
                        body: (message?.body ?? "").slice(0, 2_000),
                        files: files.slice(0, 100),
                      };
                    }),
                  ),
                { concurrency: 4 },
              ),
            ),
            // An unresolved stack boundary disables fixups without blocking ordinary commits.
            Effect.orElseSucceed(() => []),
          );
        }
      }
      const backupRoot = `refs/t3/commit-workflow/${yield* randomUUIDv4(request.cwd)}`;
      return yield* workflowProgress.run(
        request.cwd,
        "logical_commits",
        "Preparing logical commits...",
        (report) =>
          runLogicalCommitWorkflow(
            request,
            backupRoot,
            (context) =>
              textGeneration.generateCommitPlan({
                ...context,
                policy,
                modelSelection: settings.modelSelection,
              }),
            report,
            branchHistory,
          ).pipe(
            Effect.provideService(GitVcsDriver.GitVcsDriver, gitCore),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          ),
      );
    },
    (effect, request) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "splitCommits",
              cwd: request.cwd,
              detail: cause.detail,
              cause,
            }),
        ),
      ),
  );

  const resolveLayerRewriteBase = Effect.fn("GitManager.resolveLayerRewriteBase")(function* (
    cwd: string,
    requestedBaseRef?: string,
  ) {
    const stack = yield* branchStacks.inspect(cwd);
    const layer = stack.layers.find((candidate) => candidate.current);
    if (!layer || (!stack.managed && stack.layers.length < 2))
      return { baseRef: requestedBaseRef, layerBase: undefined };
    const output = Effect.fn("GitManager.layerRewriteBase.git")(function* (
      args: readonly string[],
    ) {
      return (yield* gitCore.execute({
        cwd,
        operation: "GitManager.layerRewriteBase",
        args,
      })).stdout.trim();
    });
    const fail = (detail: string) =>
      new GitManagerError({ cwd, operation: "rewriteLayer", detail });
    const parentRef =
      layer.parent === stack.base
        ? yield* resolveBaseRangeRef(cwd, layer.parent)
        : (yield* gitCore.resolveBranchName(cwd, `refs/heads/${layer.parent}`))
          ? `refs/heads/${layer.parent}`
          : yield* resolveBaseRangeRef(cwd, layer.parent);
    let boundary = layer.parentHead;
    if (boundary) {
      boundary = yield* branchStacks.refreshParentHead(
        cwd,
        layer.branch,
        boundary,
        yield* output(["rev-parse", "--verify", `${parentRef}^{commit}`]),
        yield* output(["rev-parse", "HEAD"]),
      );
    } else {
      if (layer.parent !== stack.base) {
        const ancestor = yield* gitCore.execute({
          cwd,
          operation: "GitManager.layerRewriteBase.ancestor",
          args: ["merge-base", "--is-ancestor", parentRef, "HEAD"],
          allowNonZeroExit: true,
        });
        if (ancestor.exitCode !== 0)
          return yield* fail("Restack the current layer onto its parent before rewriting commits.");
      }
      boundary = yield* output(["merge-base", "HEAD", parentRef]);
    }
    const onLayer = yield* gitCore.execute({
      cwd,
      operation: "GitManager.layerRewriteBase.current",
      args: ["merge-base", "--is-ancestor", boundary, "HEAD"],
      allowNonZeroExit: true,
    });
    if (onLayer.exitCode !== 0)
      return yield* fail(
        "The stack layer boundary changed. Restack the branch before rewriting commits.",
      );
    if (requestedBaseRef) {
      const requested = yield* output([
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${requestedBaseRef}^{commit}`,
      ]);
      const effective = yield* output(["merge-base", "HEAD", requested]);
      const within = yield* gitCore.execute({
        cwd,
        operation: "GitManager.layerRewriteBase.range",
        args: ["merge-base", "--is-ancestor", boundary, effective],
        allowNonZeroExit: true,
      });
      if (within.exitCode !== 0)
        return yield* fail(
          `Only commits in the current stack layer, after ${layer.parent}, can be rewritten.`,
        );
      boundary = effective;
    }
    return { baseRef: boundary, layerBase: layer.parent };
  });

  const runCommitWorkflow: GitManager["Service"]["runCommitWorkflow"] = Effect.fn(
    "GitManager.runCommitWorkflow",
  )(function* (input) {
    yield* branchStacks.assertIdle(input.request.cwd, false);
    let request = input.request;
    if (request.scope.type === "branch" || request.scope.type === "branch_range") {
      const boundary = yield* resolveLayerRewriteBase(request.cwd, request.scope.baseRef);
      if (boundary.baseRef)
        request = { ...request, scope: { ...request.scope, baseRef: boundary.baseRef } };
    }
    const { projectId } = yield* projectSettingsFor(request).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "runCommitWorkflow",
            cwd: request.cwd,
            detail: "Failed to get project settings.",
            cause,
          }),
      ),
    );
    const result = yield* performCommitWorkflow(request, {
      projectId,
      modelSelection: input.modelSelection,
      style: input.style,
    });
    return {
      summary:
        result.subjects.length === 0
          ? "No changes to commit."
          : [
              `Created ${result.subjects.length} logical commit(s).`,
              ...result.subjects.map((subject) => `- ${subject}`),
              `Backup: ${result.backupRef}`,
            ].join("\n"),
    };
  });

  const runSplitCommitStep = Effect.fn("runSplitCommitStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    branch: string | null,
    selectedFilePaths: readonly string[],
  ) {
    const result = yield* performCommitWorkflow(
      {
        cwd,
        expectedBranch: branch,
        scope: { type: "working_tree", filePaths: selectedFilePaths },
      },
      settings,
    );
    return result.subjects.length === 0
      ? { status: "skipped_no_changes" as const }
      : {
          status: "created" as const,
          commitSha: result.commitSha,
          subject: result.subjects.at(-1)!,
          commitCount: result.subjects.length,
          subjects: result.subjects,
        };
  });

  const generatePrContent = Effect.fn("GitManager.generatePrContent")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    baseBranch: string,
    headBranch: string,
    refs: { readonly base: string; readonly head: string },
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const creationRules =
      provider.kind === "gitlab"
        ? yield* vcsProjectConfig.resolveMergeRequestCreation({ cwd }).pipe(
            Effect.mapError(
              (cause) =>
                new GitManagerError({
                  operation: "generatePrContent",
                  cwd,
                  detail: cause.message,
                  cause,
                }),
            ),
          )
        : null;
    const baseRangeRef = refs.base;
    const rangeContext = yield* gitCore.readRangeContext(cwd, baseRangeRef, refs.head);
    const stylePolicy = yield* resolveStylePolicy(cwd, settings);
    const repositoryChangeRequestInstructions = yield* readRepositoryInstructions(
      cwd,
      ".t3code/change-request.md",
    );
    const policy = repositoryChangeRequestInstructions
      ? {
          ...stylePolicy,
          changeRequestInstructions: [
            stylePolicy.changeRequestInstructions,
            repositoryChangeRequestInstructions,
          ]
            .filter((instructions): instructions is string => Boolean(instructions))
            .join("\n\n"),
        }
      : stylePolicy;
    const changeRequestTemplate =
      settings.style.followChangeRequestTemplates && provider.readChangeRequestTemplate
        ? Option.getOrUndefined(
            yield* provider.readChangeRequestTemplate({ cwd, treeish: baseRangeRef }),
          )
        : undefined;

    const additionalContext = yield* readChangeRequestContext({ cwd, baseBranch, headBranch }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(VcsProcess.VcsProcess, vcsProcess),
      Effect.provideService(VcsProjectConfig.VcsProjectConfig, vcsProjectConfig),
    );
    const generated = yield* textGeneration.generatePrContent({
      cwd,
      baseBranch,
      headBranch,
      commitSummary: limitContext(rangeContext.commitSummary, 20_000),
      diffSummary: limitContext(rangeContext.diffSummary, 20_000),
      diffPatch: limitContext(rangeContext.diffPatch, 60_000),
      ...(changeRequestTemplate ? { changeRequestTemplate } : {}),
      ...(policy ? { policy } : {}),
      additionalContext,
      modelSelection: settings.modelSelection,
      projectId: settings.projectId,
    });
    return {
      ...generated,
      body: creationRules ? stripMergeRequestCreationActions(generated.body) : generated.body,
      creationRules,
    };
  });

  const fetchBranchCommit = Effect.fn("GitManager.fetchBranchCommit")(function* (
    cwd: string,
    remote: string,
    branch: string,
  ) {
    // After-push hooks can fetch concurrently; keep each snapshot off FETCH_HEAD.
    const ref = `refs/t3/change-request/${yield* randomUUIDv4(cwd)}`;
    return yield* Effect.gen(function* () {
      yield* gitCore.execute({
        operation: "GitManager.fetchBranchCommit",
        cwd,
        args: [
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-write-fetch-head",
          "--",
          remote,
          `refs/heads/${branch}:${ref}`,
        ],
      });
      return (yield* gitCore.resolveCommit({ cwd, revision: ref })).commitSha;
    }).pipe(
      Effect.ensuring(
        gitCore
          .execute({
            operation: "GitManager.fetchBranchCommit.cleanup",
            cwd,
            args: ["update-ref", "-d", ref],
          })
          .pipe(Effect.ignore),
      ),
    );
  });

  const runPrStep = Effect.fn("runPrStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    fallbackBranch: string | null,
    emit: GitActionProgressEmitter,
    pushRemoteRef?: { readonly remoteName: string; readonly upstreamRef: string },
    stackParent?: string,
    onCreate?: () => Effect.Effect<void>,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const terms = sourceControlDefinitions.get(provider.kind).changeRequest;
    const details = yield* gitCore.statusDetails(cwd);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "Cannot create a pull request from detached HEAD.",
      });
    }
    if (!details.hasUpstream) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "Current branch has not been pushed. Push before creating a PR.",
      });
    }

    // A configured push remote receives the commits while the branch keeps
    // tracking its upstream, so the PR head is the push remote's branch.
    const headContext = yield* resolveBranchHeadContext(
      cwd,
      pushRemoteRef ? { branch, ...pushRemoteRef } : { branch, upstreamRef: details.upstreamRef },
    );

    const existing = yield* findOpenPr(cwd, headContext);
    if (existing) {
      return {
        status: "opened_existing" as const,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRefName,
        headBranch: existing.headRefName,
        title: existing.title,
      };
    }

    if (onCreate) yield* onCreate();

    const { baseBranch, baseRef } = stackParent
      ? { baseBranch: stackParent, baseRef: stackParent }
      : yield* resolvePrBase(cwd, branch, details.upstreamRef, headContext);
    const remotes = yield* gitCore.execute({
      operation: "GitManager.changeRequestRemotes",
      cwd,
      args: ["remote"],
    });
    const remoteNames = parseRemoteNames(remotes.stdout);
    const selectedRemote = baseRef.startsWith("refs/remotes/")
      ? parseRemoteRefWithRemoteNames(baseRef.slice("refs/remotes/".length), remoteNames)
      : null;
    let remoteName = selectedRemote?.remoteName ?? (yield* gitCore.resolvePrimaryRemoteName(cwd));
    if (
      !selectedRemote &&
      headContext.isCrossRepository &&
      remoteName !== null &&
      !(yield* targetsRemote(
        cwd,
        remoteName,
        yield* resolveRemoteRepositoryContext(cwd, remoteName),
      ))
    ) {
      for (const candidate of remoteNames) {
        const repository = yield* resolveRemoteRepositoryContext(cwd, candidate);
        if (yield* targetsRemote(cwd, candidate, repository)) {
          remoteName = candidate;
          break;
        }
      }
    }
    if (remoteName === null) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "Cannot resolve the change request's remote.",
      });
    }
    const refs = {
      base: yield* fetchBranchCommit(cwd, remoteName, selectedRemote?.branchName ?? baseBranch),
      head: yield* fetchBranchCommit(
        cwd,
        headContext.remoteName ?? remoteName,
        headContext.headBranch,
      ),
    };
    yield* emit({
      kind: "phase_started",
      phase: "pr",
      label: `Generating ${terms.shortLabel} content...`,
    });
    const generated = yield* generatePrContent(
      settings,
      cwd,
      baseBranch,
      headContext.headBranch,
      refs,
    );

    let body = generated.body;
    if (generated.creationRules) {
      let subjects: string[] = [];
      if (generated.creationRules.feature || generated.creationRules.bugfix) {
        const commits = yield* gitCore.execute({
          operation: "GitManager.mergeRequestCreation.commits",
          cwd,
          args: [
            "log",
            "--no-merges",
            "--format=%s",
            "--end-of-options",
            `${refs.base}..${refs.head}`,
          ],
        });
        if (commits.stdoutTruncated)
          return yield* new GitManagerError({
            operation: "runPrStep",
            cwd,
            detail: "The commit range is too large to classify MR creation rules.",
          });
        subjects = commits.stdout.split(/\r?\n/).filter(Boolean);
      }
      body = buildMergeRequestCreationBody({
        body,
        branch: headContext.headBranch,
        subjects,
        rules: generated.creationRules,
      });
    }

    const bodyFile = path.join(
      tempDir,
      `t3code-pr-body-${process.pid}-${yield* randomUUIDv4(cwd)}.md`,
    );
    yield* fileSystem.writeFileString(bodyFile, body).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "runPrStep",
            cwd,
            detail: "Failed to write pull request body temp file.",
            cause,
          }),
      ),
    );
    yield* emit({
      kind: "phase_started",
      phase: "pr",
      label: `Creating ${terms.singular}...`,
    });
    yield* provider
      .createChangeRequest({
        cwd,
        baseRefName: baseBranch,
        headSelector: headContext.preferredHeadSelector,
        ...(provider.kind === "gitlab" &&
        headContext.isCrossRepository &&
        headContext.headRepositoryNameWithOwner
          ? {
              source: {
                repository: headContext.headRepositoryNameWithOwner,
                refName: headContext.headBranch,
              },
            }
          : {}),
        title: generated.title,
        bodyFile,
        body,
      })
      .pipe(Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.ignore)));

    // The PR already exists at this point, so a failed lookup only loses its metadata.
    const created = yield* findOpenPr(cwd, headContext).pipe(
      Effect.catch((error) =>
        Effect.logWarning("GitManager.runPrStep lookup after create failed", {
          provider: provider.kind,
          errorTag: error._tag,
        }).pipe(Effect.as(null)),
      ),
    );
    if (!created) {
      return {
        status: "created" as const,
        baseBranch,
        headBranch: headContext.headBranch,
        title: generated.title,
      };
    }

    return {
      status: "created" as const,
      url: created.url,
      number: created.number,
      baseBranch: created.baseRefName,
      headBranch: created.headRefName,
      title: created.title,
    };
  });

  const localStatus: GitManager["Service"]["localStatus"] = Effect.fn("localStatus")(
    function* (input, options) {
      const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
      return yield* Cache.get(
        options?.includeBranchChanges === false
          ? localStatusWithoutBranchChangesCache
          : localStatusResultCache,
        cacheKey,
      );
    },
  );
  const remoteStatus: GitManager["Service"]["remoteStatus"] = Effect.fn("remoteStatus")(
    function* (input, options) {
      const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
      if (options?.refreshUpstream === false || options?.refreshMissingPullRequest) {
        return yield* readRemoteStatus(cacheKey, options);
      }
      return yield* Cache.get(remoteStatusResultCache, cacheKey);
    },
  );
  const status: GitManager["Service"]["status"] = Effect.fn("status")(function* (input) {
    const [local, remote] = yield* Effect.all([localStatus(input), remoteStatus(input)], {
      concurrency: "unbounded",
    });
    return mergeGitStatusParts(local, remote);
  });
  // Closed PR results can settle threads or remove worktrees; confirm fresh git state before
  // persisting, and before acting when a caller skipped confirmation (`confirmTerminal: false`).
  const prLookupGitStateByKey = new Map<
    string,
    { readonly readAtMs: number; readonly value: string | null }
  >();
  const rememberPrLookupGitState = Effect.fn("GitManager.rememberPrLookupGitState")(function* <E>(
    cwd: string,
    key: string,
    fresh: boolean,
    read: Effect.Effect<string | null, E>,
  ) {
    const entryKey = `${cwd}\u0000${key}`;
    const readAtMs = yield* Clock.currentTimeMillis;
    const remembered = prLookupGitStateByKey.get(entryKey);
    if (
      !fresh &&
      remembered !== undefined &&
      readAtMs - remembered.readAtMs < Duration.toMillis(PR_LOOKUP_GIT_STATE_TTL)
    ) {
      return remembered.value;
    }
    // invalidateStatus bumps the epoch. A read that started before a T3 git
    // action, or before a newer read finished, must not replace their state.
    const epoch = prLookupEpoch(cwd);
    const value = yield* read;
    const latest = prLookupGitStateByKey.get(entryKey);
    if (prLookupEpoch(cwd) !== epoch || (latest !== undefined && latest.readAtMs > readAtMs)) {
      return value;
    }
    prLookupGitStateByKey.delete(entryKey);
    if (prLookupGitStateByKey.size >= PR_LOOKUP_CACHE_CAPACITY) {
      const oldestKey = prLookupGitStateByKey.keys().next().value;
      if (oldestKey !== undefined) prLookupGitStateByKey.delete(oldestKey);
    }
    prLookupGitStateByKey.set(entryKey, { readAtMs, value });
    return value;
  });
  const branchPrLookups = yield* Semaphore.make(BRANCH_PR_LOOKUP_CONCURRENCY);
  const settledPrLookupByBranchKey = new Map<
    string,
    { readonly url: string; readonly fingerprint: string; readonly confirmedAtMs: number }
  >();
  const forgetPrLookupGitState = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.map((cacheCwd) => {
        const prefix = `${cacheCwd}\u0000`;
        for (const key of prLookupGitStateByKey.keys()) {
          if (key.startsWith(prefix)) prLookupGitStateByKey.delete(key);
        }
      }),
    );
  const resolvePrLookupRepositoryIdentity = Effect.fn("resolvePrLookupRepositoryIdentity")(
    function* (
      cwd: string,
      branch: string,
      remoteNameOverride: string | undefined,
      fresh: boolean,
    ) {
      const readConfig = (key: string) =>
        rememberPrLookupGitState(
          cwd,
          `config\u0000${key}`,
          fresh,
          gitCore.readConfigValue(cwd, key),
        ).pipe(Effect.orElseSucceed(() => null));
      const readRemoteUrlKey = (remoteName: string | null) =>
        remoteName === null
          ? Effect.succeed(null)
          : rememberPrLookupGitState(
              cwd,
              `remoteUrl\u0000${remoteName}`,
              fresh,
              readRemoteUrl(cwd, remoteName),
            ).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map((remoteUrl) =>
                remoteUrl ? sourceControlDefinitions.repositoryKeyFromRemote(remoteUrl) : null,
              ),
            );
      const remoteName = publishedRemoteName(
        remoteNameOverride ?? (yield* readConfig(`branch.${branch}.remote`)),
      );
      const [headRemoteUrlKey, targetRemoteUrlKey] =
        remoteName === "origin"
          ? yield* readRemoteUrlKey("origin").pipe(Effect.map((key) => [key, key] as const))
          : yield* Effect.all([readRemoteUrlKey(remoteName), readRemoteUrlKey("origin")], {
              concurrency: "unbounded",
            });
      return {
        remoteName,
        headRemoteUrlKey: headRemoteUrlKey ?? (remoteName === null ? targetRemoteUrlKey : null),
        targetRemoteUrlKey,
      };
    },
  );
  // objectname lets a settled PR result notice new commits on its branch.
  const readPrLookupBranchRef = (cacheCwd: string, branch: string, fresh: boolean) =>
    rememberPrLookupGitState(
      cacheCwd,
      `branchRef\u0000${branch}`,
      fresh,
      gitCore
        .execute({
          operation: "GitManager.branchPullRequest.branchRef",
          cwd: cacheCwd,
          args: [
            "for-each-ref",
            "--format=%(refname)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(objectname)",
            `refs/heads/${branch}`,
          ],
        })
        .pipe(Effect.map((result) => result.stdout)),
    );
  const readSettledPrLookupFingerprint = (cacheCwd: string, branch: string) =>
    Effect.all(
      [
        readPrLookupBranchRef(cacheCwd, branch, true),
        gitCore
          .execute({
            operation: "GitManager.branchPullRequest.remoteUrls",
            cwd: cacheCwd,
            args: ["config", "--get-regexp", "^remote\\..*\\.url$"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.map((result) => result.stdout)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map((parts) => parts.join("\u0000")));
  const lookupBranchPullRequest = Effect.fn("lookupBranchPullRequest")(function* (
    cacheCwd: string,
    branch: string,
    options: { readonly refresh: boolean; readonly freshGitState: boolean },
  ) {
    const remember = <E>(key: string, read: Effect.Effect<string | null, E>) =>
      rememberPrLookupGitState(cacheCwd, key, options.freshGitState, read);
    const remotes = yield* remember(
      "remotes",
      gitCore
        .execute({
          operation: "GitManager.branchPullRequest.remotes",
          cwd: cacheCwd,
          args: ["remote"],
        })
        .pipe(Effect.map((result) => result.stdout)),
    );
    const remoteNames = (remotes ?? "")
      .split("\n")
      .map((remoteName) => remoteName.trim())
      .filter((remoteName) => remoteName.length > 0);
    const [firstRemoteName] = remoteNames;
    if (firstRemoteName === undefined) return null;
    const branchRef = yield* readPrLookupBranchRef(cacheCwd, branch, options.freshGitState);
    const expectedRefName = `refs/heads/${branch}`;
    const exactBranch = (branchRef ?? "")
      .split("\n")
      .find((line) => line.split("\u0000", 1)[0] === expectedRefName);
    const [refName = "", savedUpstream = "", savedRemoteName = "", savedRemoteRef = ""] =
      exactBranch?.split("\u0000") ?? [];
    const localBranchExists = refName.length > 0;
    let upstreamRef: string | null = null;
    let remoteName: string | null = null;
    if (savedUpstream.length > 0) {
      if (savedRemoteName.length === 0 || savedRemoteRef.length === 0) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Saved upstream for ${branch} is incomplete.`,
        });
      }
      remoteName = savedRemoteName;
      const upstreamBranch = savedRemoteRef.replace(/^refs\/heads\//, "");
      upstreamRef = `${remoteName}/${upstreamBranch}`;
    } else if (!localBranchExists) {
      const trackingRemotes = yield* remember(
        `trackingRemotes\u0000${branch}`,
        gitCore
          .execute({
            operation: "GitManager.branchPullRequest.remoteTrackingRefs",
            cwd: cacheCwd,
            args: ["for-each-ref", "--format=%(refname)", "refs/remotes"],
          })
          .pipe(
            Effect.map((trackingRefs) => {
              const refNames = new Set(
                trackingRefs.stdout
                  .split("\n")
                  .map((remoteRef) => remoteRef.trim())
                  .filter((remoteRef) => remoteRef.length > 0),
              );
              return remoteNames
                .filter((candidate) => refNames.has(`refs/remotes/${candidate}/${branch}`))
                .join("\n");
            }),
          ),
      );
      const matchingRemoteNames = (trackingRemotes ?? "")
        .split("\n")
        .filter((candidate) => candidate.length > 0);
      if (matchingRemoteNames.length > 1) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Multiple remotes track ${branch}. Its pull request is ambiguous.`,
        });
      }
      remoteName = matchingRemoteNames[0] ?? null;
      if (remoteName !== null) {
        upstreamRef = `${remoteName}/${branch}`;
      }
    }
    const defaultRemoteName = remoteNames.includes("origin") ? "origin" : firstRemoteName;
    const defaultBranch = yield* remember(
      `defaultBranch\u0000${defaultRemoteName}`,
      gitCore.resolveDefaultBranchName(cacheCwd, defaultRemoteName),
    ).pipe(Effect.orElseSucceed(() => null));
    const cacheKey = prLookupCacheKey(cacheCwd, {
      branch,
      upstreamRef,
      defaultBranch,
      localBranchExists,
      ...(localBranchExists ? {} : { remoteName }),
    });
    if (options.refresh) {
      const cached = yield* Cache.getOption(prLookupCache, cacheKey).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(cached)) yield* Cache.invalidate(prLookupCache, cacheKey);
    }
    let cached = yield* getPrLookup(cacheKey);
    // Lookup may use a fork instead of the saved upstream; verify the remote actually queried.
    const identityRemoteName = (headContext: BranchHeadContext) =>
      headContext.remoteName ?? remoteName ?? undefined;
    const currentIdentity = yield* resolvePrLookupRepositoryIdentity(
      cacheCwd,
      branch,
      identityRemoteName(cached.headContext),
      options.freshGitState,
    );
    const canVerifyIdentity = (headContext: BranchHeadContext, identity: typeof currentIdentity) =>
      !(
        (headContext.headRemoteUrlKey !== null && identity.headRemoteUrlKey === null) ||
        (headContext.targetRemoteUrlKey !== null && identity.targetRemoteUrlKey === null)
      );
    const hasSameIdentity = (headContext: BranchHeadContext, identity: typeof currentIdentity) =>
      headContext.headRemoteUrlKey === identity.headRemoteUrlKey &&
      headContext.targetRemoteUrlKey === identity.targetRemoteUrlKey;
    if (!canVerifyIdentity(cached.headContext, currentIdentity)) {
      return yield* new GitManagerError({
        operation: "branchPullRequest",
        cwd: cacheCwd,
        detail: `Repository identity for ${branch} could not be verified.`,
      });
    }
    if (!hasSameIdentity(cached.headContext, currentIdentity)) {
      yield* Cache.invalidate(prLookupCache, cacheKey);
      cached = yield* getPrLookup(cacheKey);
      const refreshedIdentity = yield* resolvePrLookupRepositoryIdentity(
        cacheCwd,
        branch,
        identityRemoteName(cached.headContext),
        true,
      );
      if (
        !canVerifyIdentity(cached.headContext, refreshedIdentity) ||
        !hasSameIdentity(cached.headContext, refreshedIdentity)
      ) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Repository identity for ${branch} changed during pull request lookup.`,
        });
      }
    }
    const { latest } = cached;
    if (latest === null) return null;
    if (
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master"))) &&
      latest.state !== "open"
    ) {
      return null;
    }
    return {
      ...toStatusPr(latest),
      closedAt: latest.closedAt ?? null,
      mergedAt: latest.mergedAt ?? null,
      headSha: latest.headSha ?? null,
      // Hosting CLIs may target upstream; the PR URL identifies its actual repository.
      repositoryKey: pullRequestRepositoryKey(latest.url),
    };
  });

  const checkedOutPullRequestKey = (branch: string) => `branch.${branch}.t3-pull-request`;

  const branchPullRequest: GitManager["Service"]["branchPullRequest"] = Effect.fn(
    "branchPullRequest",
  )(function* ({ cwd, branch }, options) {
    const cacheCwd = yield* normalizeStatusCacheKey(cwd);
    const refresh = options?.refresh === true;
    const freshGitState = refresh || options?.freshGitState === true;
    const pullRequest = yield* lookupBranchPullRequest(cacheCwd, branch, {
      refresh,
      freshGitState,
    });
    if (
      pullRequest === null ||
      pullRequest.state === "open" ||
      freshGitState ||
      options?.confirmTerminal === false
    ) {
      return pullRequest;
    }
    // A confirmed closed or merged result stays final until the branch or remotes change,
    // with a periodic fresh lookup so a new PR from a reused branch still shows up.
    const settledKey = `${cacheCwd}\u0000${branch}`;
    const now = yield* Clock.currentTimeMillis;
    const settled = settledPrLookupByBranchKey.get(settledKey);
    // Read before any fresh lookup, so a change made during it forces another one.
    const fingerprint = yield* readSettledPrLookupFingerprint(cacheCwd, branch);
    if (
      settled !== undefined &&
      settled.url === pullRequest.url &&
      settled.fingerprint === fingerprint &&
      now - settled.confirmedAtMs < Duration.toMillis(SETTLED_PR_LOOKUP_RECHECK_INTERVAL)
    ) {
      return pullRequest;
    }
    const confirmed = yield* lookupBranchPullRequest(cacheCwd, branch, {
      refresh: false,
      freshGitState: true,
    });
    settledPrLookupByBranchKey.delete(settledKey);
    if (confirmed !== null && confirmed.state !== "open") {
      if (settledPrLookupByBranchKey.size >= PR_LOOKUP_CACHE_CAPACITY) {
        const oldestKey = settledPrLookupByBranchKey.keys().next().value;
        if (oldestKey !== undefined) settledPrLookupByBranchKey.delete(oldestKey);
      }
      settledPrLookupByBranchKey.set(settledKey, {
        url: confirmed.url,
        fingerprint,
        confirmedAtMs: now,
      });
    }
    return confirmed;
  }, branchPrLookups.withPermits(1));

  const checkedOutPullRequest: GitManager["Service"]["checkedOutPullRequest"] = Effect.fn(
    "checkedOutPullRequest",
  )(function* ({ cwd, branch, url }) {
    const checkedOutUrl = yield* gitCore
      .readConfigValue(cwd, checkedOutPullRequestKey(branch))
      .pipe(Effect.orElseSucceed(() => null));
    return checkedOutUrl === url;
  });

  const invalidateLocalStatus: GitManager["Service"]["invalidateLocalStatus"] = Effect.fn(
    "invalidateLocalStatus",
  )(function* (cwd) {
    yield* invalidateLocalStatusResultCache(cwd);
  });
  const invalidateRemoteStatus: GitManager["Service"]["invalidateRemoteStatus"] = Effect.fn(
    "invalidateRemoteStatus",
  )(function* (cwd) {
    yield* invalidateRemoteStatusResultCache(cwd);
  });
  const invalidateStatus: GitManager["Service"]["invalidateStatus"] = Effect.fn("invalidateStatus")(
    function* (cwd) {
      yield* invalidateLocalStatusResultCache(cwd);
      yield* invalidateRemoteStatusResultCache(cwd);
      yield* bumpPrLookupEpoch(cwd);
      yield* forgetPrLookupGitState(cwd);
    },
  );

  // A user is waiting on these, so a host's background rate-limit pause must not refuse them.
  const asUserAction = Effect.provideService(SourceControlRateLimit.Interactive, true);

  const resolvePullRequest: GitManager["Service"]["resolvePullRequest"] = Effect.fn(
    "resolvePullRequest",
  )(function* (input) {
    const pullRequest = yield* (yield* sourceControlProvider(input.cwd))
      .getChangeRequest({
        cwd: input.cwd,
        reference: normalizePullRequestReference(input.reference),
      })
      .pipe(Effect.map((resolved) => toResolvedPullRequest(resolved)));

    return { pullRequest };
  }, asUserAction);

  const ensureNoTrackedChanges = Effect.fn("ensureNoTrackedChanges")(function* (
    cwd: string,
    pullRequestNumber: number,
  ) {
    const trackedChanges = yield* gitCore.execute({
      operation: "GitManager.preparePullRequestThread.trackedChanges",
      cwd,
      args: ["status", "--porcelain", "--untracked-files=no"],
    });
    if (trackedChanges.stdout.trim().length > 0) {
      return yield* new GitManagerError({
        operation: "preparePullRequestThread",
        cwd,
        detail: `This repository has uncommitted changes. Commit or stash them before checking out pull request #${pullRequestNumber} here, or check it out in its own folder.`,
      });
    }
  });

  // Some hosts only switch branches on checkout; use the existing lossless refresh to advance them.
  const moveToPullRequestHead = (cwd: string, headSha: string | undefined) =>
    headSha === undefined || !/^[0-9a-f]{7,64}$/i.test(headSha)
      ? Effect.succeed(false)
      : gitCore.resolveCommit({ cwd, revision: headSha }).pipe(
          Effect.flatMap(({ commitSha }) =>
            gitCore.refreshCheckedOutBranch({ cwd, targetCommit: commitSha }),
          ),
          Effect.map((refreshed) => refreshed.onTarget),
          Effect.orElseSucceed(() => false),
        );

  const preparePullRequestThread: GitManager["Service"]["preparePullRequestThread"] = Effect.fn(
    "preparePullRequestThread",
  )(function* (input) {
    const maybeRunSetupScript = (worktreePath: string) => {
      if (!input.threadId) {
        return Effect.void;
      }
      return projectSetupScriptRunner
        .runForThread({
          threadId: input.threadId,
          projectCwd: input.cwd,
          worktreePath,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitManager.preparePullRequestThread setup script failed", {
              threadId: input.threadId,
              worktreePath,
              cause: error,
            }).pipe(Effect.asVoid),
          ),
        );
    };
    return yield* Effect.gen(function* () {
      const normalizedReference = normalizePullRequestReference(input.reference);
      const rootWorktreePath = yield* canonicalizeExistingPath(input.cwd);
      const pullRequestSummary = yield* (yield* sourceControlProvider(input.cwd)).getChangeRequest({
        cwd: input.cwd,
        reference: normalizedReference,
      });
      const pullRequest = toResolvedPullRequest(pullRequestSummary);

      if (input.mode === "local") {
        yield* ensureNoTrackedChanges(input.cwd, pullRequest.number);
        yield* (yield* sourceControlProvider(input.cwd)).checkoutChangeRequest({
          cwd: input.cwd,
          reference: normalizedReference,
        });
        const details = yield* gitCore.statusDetails(input.cwd);
        const branch = details.branch ?? pullRequest.headBranch;
        yield* configurePullRequestHeadUpstream(
          input.cwd,
          {
            ...pullRequest,
            ...toPullRequestHeadRemoteInfo(pullRequestSummary),
          },
          branch,
        );
        return {
          pullRequest,
          branch,
          worktreePath: null,
          isOnPullRequestHead: yield* moveToPullRequestHead(input.cwd, pullRequestSummary.headSha),
        };
      }

      const ensureExistingWorktreeUpstream = Effect.fn("ensureExistingWorktreeUpstream")(function* (
        worktreePath: string,
      ) {
        const details = yield* gitCore.statusDetails(worktreePath);
        yield* configurePullRequestHeadUpstream(
          worktreePath,
          {
            ...pullRequest,
            ...toPullRequestHeadRemoteInfo(pullRequestSummary),
          },
          details.branch ?? pullRequest.headBranch,
        );
      });

      const pullRequestWithRemoteInfo = {
        ...pullRequest,
        ...toPullRequestHeadRemoteInfo(pullRequestSummary),
      } as const;
      const localBranches = pullRequestWithRemoteInfo.isCrossRepository
        ? new Set(
            (yield* gitCore.execute({
              operation: "GitManager.preparePullRequestThread.localBranches",
              cwd: input.cwd,
              args: ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
              timeoutMs: 5_000,
            })).stdout
              .split("\n")
              .filter((name) => name.length > 0),
          )
        : new Set<string>();
      const localPullRequestBranch = resolvePullRequestWorktreeLocalBranchName(
        pullRequestWithRemoteInfo,
        localBranches,
      );

      // Git refuses to move checked-out branches; advance reused checkouts from inside their worktree.
      const reuseExistingWorktree = Effect.fn("reuseExistingWorktree")(function* (
        worktreePath: string,
        checkedOutBranch: string,
      ) {
        if (checkedOutBranch !== localPullRequestBranch) {
          // Bare-name matches may be unrelated local branches; preserve their work and tracking config.
          return {
            pullRequest,
            branch: localPullRequestBranch,
            worktreePath,
            isOnPullRequestHead: false,
          };
        }

        // Capture upstream before its forced fetch so rewritten heads remain distinguishable from local commits.
        const upstreamCommitBeforeFetch = yield* gitCore
          .resolveCommit({ cwd: worktreePath, revision: "@{upstream}" })
          .pipe(
            Effect.map((resolved) => resolved.commitSha),
            Effect.orElseSucceed(() => null),
          );

        yield* ensureExistingWorktreeUpstream(worktreePath);

        // The pull request's own ref, because it is the only thing that certainly names its
        // head. The branch's upstream does not: configuring it is best-effort, so a branch cut
        // from `origin/main` whose head branch has since been deleted still resolves — and
        // following it would move the checkout onto main and call that the pull request.
        const refreshed = yield* changeRequestHeadRef(worktreePath, pullRequest.number).pipe(
          Effect.flatMap((ref) => gitCore.fetchRefCommit({ cwd: worktreePath, ref })),
          // A host that publishes no head ref leaves the remote-tracking branch,
          // taken only where it is the head branch's own rather than whatever the checkout
          // happened to be cut from.
          Effect.catch(() =>
            Effect.gen(function* () {
              const details = yield* gitCore.statusDetails(worktreePath);
              if (
                details.upstreamRef === null ||
                !details.upstreamRef.endsWith(`/${pullRequest.headBranch}`)
              ) {
                return yield* new GitManagerError({
                  operation: "preparePullRequestThread",
                  cwd: worktreePath,
                  detail: "The pull request head could not be resolved for this checkout.",
                });
              }
              return yield* gitCore.resolveCommit({
                cwd: worktreePath,
                revision: details.upstreamRef,
              });
            }),
          ),
          Effect.flatMap((target) =>
            gitCore.refreshCheckedOutBranch({
              cwd: worktreePath,
              targetCommit: target.commitSha,
              resetWhenHeadCommit: upstreamCommitBeforeFetch,
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning(
              "GitManager.preparePullRequestThread reused worktree refresh failed",
              {
                worktreePath,
                localBranch: localPullRequestBranch,
                cause: error,
              },
            ).pipe(Effect.as({ moved: false, onTarget: false })),
          ),
        );

        // Setup can disrupt other threads using this worktree; rerun only when the checkout moved.
        if (refreshed.moved) {
          yield* maybeRunSetupScript(worktreePath);
        }

        return {
          pullRequest,
          branch: localPullRequestBranch,
          worktreePath,
          isOnPullRequestHead: refreshed.onTarget,
        };
      });

      const findLocalHeadBranch = Effect.fn("findLocalHeadBranch")(function* (cwd: string) {
        for (const [index, name] of [
          ...new Set([localPullRequestBranch, pullRequest.headBranch]),
        ].entries()) {
          let cursor: number | undefined;
          do {
            const result = yield* gitCore.listRefs({
              cwd,
              refKind: "local",
              query: name,
              cursor,
              refresh: index === 0 && cursor === undefined,
            });
            for (const branch of result.refs) {
              if (branch.name !== name) {
                continue;
              }
              if (name === localPullRequestBranch) {
                return branch;
              }
              if (branch.worktreePath) {
                const worktreePath = yield* canonicalizeExistingPath(branch.worktreePath);
                if (worktreePath !== rootWorktreePath) {
                  return branch;
                }
              }
            }
            cursor = result.nextCursor ?? undefined;
          } while (cursor !== undefined);
        }

        return null;
      });

      // Claim the branch before refreshing, but initialize submodules only after selecting its head.
      const refreshNewWorktree = Effect.fn("refreshNewWorktree")(function* (cwd: string) {
        const upstreamCommitBeforeFetch = yield* gitCore
          .resolveCommit({ cwd, revision: "@{upstream}" })
          .pipe(
            Effect.map((resolved) => resolved.commitSha),
            Effect.orElseSucceed(() => null),
          );
        yield* configurePullRequestHeadUpstream(
          cwd,
          pullRequestWithRemoteInfo,
          localPullRequestBranch,
        );
        const target = yield* changeRequestHeadRef(cwd, pullRequest.number).pipe(
          Effect.flatMap((ref) => gitCore.fetchRefCommit({ cwd, ref })),
          Effect.filterOrFail(
            (resolved) =>
              pullRequestSummary.headSha === undefined ||
              resolved.commitSha === pullRequestSummary.headSha,
            () =>
              new GitManagerError({
                operation: "preparePullRequestThread",
                cwd,
                detail: "The fetched ref does not match the pull request head.",
              }),
          ),
          Effect.catch(() =>
            gitCore.resolveCommit({ cwd, revision: "@{upstream}" }).pipe(
              Effect.filterOrFail(
                (resolved) => resolved.commitSha === pullRequestSummary.headSha,
                () =>
                  new GitManagerError({
                    operation: "preparePullRequestThread",
                    cwd,
                    detail: "The configured upstream does not match the pull request head.",
                  }),
              ),
            ),
          ),
        );
        const { commitSha: headCommit } = yield* gitCore.resolveCommit({ cwd, revision: "HEAD" });
        // A head that was ever published loses nothing when reset, even if a fetch already moved its upstream.
        const gitLines = (args: ReadonlyArray<string>) =>
          gitCore
            .execute({
              operation: "GitManager.preparePullRequestThread.publishedHead",
              cwd,
              args,
              allowNonZeroExit: true,
              timeoutMs: 5_000,
            })
            .pipe(
              Effect.map((result) =>
                result.exitCode === 0 ? result.stdout.split("\n").filter(Boolean) : [],
              ),
            );
        const publishedHead =
          (yield* gitLines(["for-each-ref", "--contains", headCommit, "refs/remotes"])).length >
            0 ||
          (yield* gitLines(["log", "--walk-reflogs", "--format=%H", "@{upstream}"])).includes(
            headCommit,
          );
        return yield* gitCore
          .refreshCheckedOutBranch({
            cwd,
            targetCommit: target.commitSha,
            resetWhenHeadCommit: publishedHead ? headCommit : upstreamCommitBeforeFetch,
          })
          .pipe(Effect.map((result) => result.onTarget));
      });

      const createPullRequestWorktree = Effect.fn("createPullRequestWorktree")(function* (
        onWorktreeClaimed?: (path: string) => Effect.Effect<void>,
      ) {
        return yield* gitCore.createWorktree(
          {
            cwd: input.cwd,
            refName: localPullRequestBranch,
            path: null,
          },
          {
            ...(onWorktreeClaimed ? { progress: { onWorktreeClaimed } } : {}),
            ...(yield* readWorktreeCreationSettings),
            submodules: yield* projectSettingsFor(input).pipe(
              Effect.map(({ settings }) => settings.worktreeSubmodules),
              Effect.orElseSucceed(() => null),
            ),
          },
        );
      });

      const existingBranchBeforeFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchBeforeFetchPath = existingBranchBeforeFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchBeforeFetch.worktreePath)
        : null;
      if (
        existingBranchBeforeFetch?.worktreePath &&
        existingBranchBeforeFetchPath !== rootWorktreePath
      ) {
        return yield* reuseExistingWorktree(
          existingBranchBeforeFetch.worktreePath,
          existingBranchBeforeFetch.name,
        );
      }
      if (existingBranchBeforeFetchPath === rootWorktreePath) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          detail:
            "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
        });
      }
      // Materializing would force this branch onto the head.
      if (existingBranchBeforeFetch !== null) {
        let isOnPullRequestHead = false;
        const worktree = yield* createPullRequestWorktree((cwd) =>
          refreshNewWorktree(cwd).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                "GitManager.preparePullRequestThread existing branch refresh failed",
                {
                  localBranch: localPullRequestBranch,
                  cause: error,
                },
              ).pipe(Effect.as(false)),
            ),
            Effect.tap((onTarget) =>
              Effect.sync(() => {
                isOnPullRequestHead = onTarget;
              }),
            ),
            Effect.asVoid,
          ),
        );
        yield* maybeRunSetupScript(worktree.worktree.path);
        return {
          pullRequest,
          branch: worktree.worktree.refName,
          worktreePath: worktree.worktree.path,
          isOnPullRequestHead,
        };
      }

      yield* materializePullRequestHeadBranch(
        input.cwd,
        pullRequestWithRemoteInfo,
        localPullRequestBranch,
      );

      const existingBranchAfterFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchAfterFetchPath = existingBranchAfterFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchAfterFetch.worktreePath)
        : null;
      if (
        existingBranchAfterFetch?.worktreePath &&
        existingBranchAfterFetchPath !== rootWorktreePath
      ) {
        return yield* reuseExistingWorktree(
          existingBranchAfterFetch.worktreePath,
          existingBranchAfterFetch.name,
        );
      }
      if (existingBranchAfterFetchPath === rootWorktreePath) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          detail:
            "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
        });
      }

      const worktree = yield* createPullRequestWorktree();
      yield* ensureExistingWorktreeUpstream(worktree.worktree.path);
      yield* maybeRunSetupScript(worktree.worktree.path);

      return {
        pullRequest,
        branch: worktree.worktree.refName,
        worktreePath: worktree.worktree.path,
        isOnPullRequestHead: true,
      };
    }).pipe(
      Effect.tap((result) =>
        gitCore
          .writeConfigValue({
            cwd: input.cwd,
            key: checkedOutPullRequestKey(result.branch),
            value: result.pullRequest.url,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("GitManager.preparePullRequestThread could not mark the branch", {
                branch: result.branch,
                cause,
              }),
            ),
          ),
      ),
      Effect.ensuring(invalidateStatus(input.cwd)),
    );
  }, asUserAction);

  const runFeatureBranchStep = Effect.fn("runFeatureBranchStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    branch: string | null,
    commitMessage?: string,
    filePaths?: readonly string[],
    branchOnly = false,
    branchName?: string,
  ) {
    if (branchName !== undefined) {
      const currentStatus = yield* gitCore.statusDetailsLocal(cwd);
      if (currentStatus.branch !== branch) {
        return yield* new GitManagerError({
          operation: "runFeatureBranchStep",
          cwd,
          detail:
            "The branch changed while preparing the feature branch. Reopen the commit dialog and try again.",
        });
      }
      yield* gitCore.createRef({ cwd, refName: branchName, switchRef: true });
      return {
        branchStep: { status: "created" as const, name: branchName },
        resolvedCommitMessage: commitMessage,
        resolvedCommitSuggestion: undefined,
      };
    }
    const hasChanges = (yield* gitCore.statusDetailsLocal(cwd)).hasWorkingTreeChanges;
    const committedContext =
      (branchOnly && branch === null) || !hasChanges
        ? yield* gitCore.resolveBaseRef(cwd, "HEAD").pipe(
            Effect.flatMap((baseRef) =>
              baseRef === null
                ? Effect.succeed(null)
                : gitCore.readRangeContext(cwd, baseRef).pipe(
                    Effect.map((context) => {
                      const stagedSummary = context.diffSummary.trim();
                      const stagedPatch = context.diffPatch.trim();
                      return stagedSummary.length > 0 || stagedPatch.length > 0
                        ? { stagedSummary, stagedPatch }
                        : null;
                    }),
                  ),
            ),
          )
        : undefined;
    const suggestion =
      committedContext === null
        ? null
        : yield* resolveCommitAndBranchSuggestion({
            cwd,
            branch,
            ...(commitMessage ? { commitMessage } : {}),
            ...(filePaths ? { filePaths } : {}),
            ...(committedContext ? { context: committedContext } : {}),
            includeBranch: true,
            settings,
          });
    if (!suggestion) {
      return yield* new GitManagerError({
        operation: "runFeatureBranchStep",
        cwd,
        detail:
          "Cannot create a feature branch: there are no working-tree changes or committed diff against the main ref.",
      });
    }

    const naming = yield* vcsProjectConfig.resolveBranchNaming({ cwd });
    const suggestedBranch = suggestion.branch ?? sanitizeFeatureBranchName(suggestion.subject);
    const preferredBranch = removeBuiltInFeaturePrefix(suggestedBranch, naming);
    const existingBranchNames = yield* gitCore.listLocalBranchNames(cwd);
    const resolvedBranch = resolveAutoBranchName(existingBranchNames, preferredBranch, naming);

    const currentStatus = yield* gitCore.statusDetailsLocal(cwd);
    if (currentStatus.branch !== branch) {
      return yield* new GitManagerError({
        operation: "runFeatureBranchStep",
        cwd,
        detail:
          "The branch changed while preparing the feature branch. Reopen the commit dialog and try again.",
      });
    }
    yield* gitCore.createRef({ cwd, refName: resolvedBranch, switchRef: true });

    return {
      branchStep: { status: "created" as const, name: resolvedBranch },
      resolvedCommitMessage: suggestion?.commitMessage,
      resolvedCommitSuggestion: suggestion ?? undefined,
    };
  });

  const createFeatureBranch: GitManager["Service"]["createFeatureBranch"] = Effect.fn(
    "GitManager.createFeatureBranch",
  )(function* (input) {
    const status = yield* gitCore.statusDetailsLocal(input.cwd);
    if (status.branch !== input.expectedBranch) {
      return yield* new GitManagerError({
        operation: "createFeatureBranch",
        cwd: input.cwd,
        detail: "The branch changed. Reopen the commit dialog and try again.",
      });
    }
    const result = yield* runFeatureBranchStep(
      input.settings,
      input.cwd,
      input.expectedBranch,
      undefined,
      input.filePaths,
    );
    return result.branchStep.name;
  });

  const readCommitObject = Effect.fn("readCommitObject")(function* (cwd: string, sha: string) {
    const result = yield* gitCore.execute({
      operation: "GitManager.readCommitObject",
      cwd,
      args: ["cat-file", "commit", sha],
      maxOutputBytes: MAX_COMMIT_MESSAGE_PATCH_BYTES,
    });
    const commit = parseCommitObject(sha, result.stdout);
    if (!commit) {
      return yield* new GitManagerError({
        operation: "readCommitObject",
        cwd,
        detail: `Could not parse commit ${sha.slice(0, SHORT_SHA_LENGTH)}.`,
      });
    }
    return commit;
  });

  const resolveRewriteableCommitObjects = Effect.fn("resolveRewriteableCommitObjects")(function* (
    cwd: string,
    requestedBaseRef?: string,
  ) {
    const status = yield* gitCore.statusDetails(cwd);
    if (!status.isRepo || !status.branch) {
      return yield* new GitManagerError({
        operation: "resolveRewriteableCommitObjects",
        cwd,
        detail: "Commit messages can only be rewritten on a checked-out Git branch.",
      });
    }

    const layer = yield* resolveLayerRewriteBase(cwd, requestedBaseRef);
    requestedBaseRef = layer.baseRef;
    const headResult = yield* gitCore.execute({
      operation: "GitManager.resolveRewriteableCommitObjects.head",
      cwd,
      args: ["rev-parse", "HEAD"],
    });
    const headSha = headResult.stdout.trim();
    const baseRef = requestedBaseRef
      ? (yield* gitCore.execute({
          operation: "GitManager.resolveRewriteableCommitObjects.base",
          cwd,
          args: ["rev-parse", "--verify", "--end-of-options", `${requestedBaseRef}^{commit}`],
        })).stdout.trim()
      : yield* gitCore.resolveBaseRef(cwd, status.branch);
    const rewriteableCount = Math.min(
      MAX_REWRITEABLE_COMMITS,
      requestedBaseRef
        ? MAX_REWRITEABLE_COMMITS
        : status.aheadOfDefaultCount > 0
          ? status.aheadOfDefaultCount
          : status.aheadCount,
    );
    const args =
      rewriteableCount > 0
        ? [
            "rev-list",
            "--first-parent",
            "--reverse",
            `--max-count=${rewriteableCount}`,
            "HEAD",
            ...(baseRef !== null ? ["--not", baseRef] : []),
          ]
        : null;
    const shas = args
      ? yield* gitCore
          .execute({
            operation: "GitManager.resolveRewriteableCommitObjects.list",
            cwd,
            args,
          })
          .pipe(
            Effect.map((result) =>
              result.stdout
                .split(/\r?\n/g)
                .map((line) => line.trim())
                .filter((line) => line.length > 0),
            ),
          )
      : [];
    const commits = yield* Effect.forEach(shas, (sha) => readCommitObject(cwd, sha), {
      concurrency: 4,
    });
    return { branch: status.branch, headSha, commits, layerBase: layer.layerBase };
  });

  const listCommitFiles = Effect.fn("listCommitFiles")(function* (
    cwd: string,
    commit: CommitObjectDetails,
  ) {
    const firstParent = commit.parentShas[0];
    const args = firstParent
      ? ["diff", "--name-only", "-z", firstParent, commit.sha, "--"]
      : ["ls-tree", "-r", "--name-only", "-z", commit.sha];
    const result = yield* gitCore.execute({
      operation: "GitManager.listCommitFiles",
      cwd,
      args,
      maxOutputBytes: 1_000_000,
    });
    return result.stdout.split("\0").filter((filePath) => filePath.length > 0);
  });

  const listRewriteableCommits: GitManager["Service"]["listRewriteableCommits"] = Effect.fn(
    "listRewriteableCommits",
  )(function* (input) {
    const resolved = yield* resolveRewriteableCommitObjects(input.cwd, input.baseRef);
    const commits = yield* Effect.forEach(
      resolved.commits,
      (commit) =>
        listCommitFiles(input.cwd, commit).pipe(
          Effect.map((files) => {
            const parsedMessage = parseCustomCommitMessage(commit.message);
            const timestampSeconds = Number.parseInt(commit.authorDate.split(" ")[0] ?? "", 10);
            return {
              sha: commit.sha,
              shortSha: commit.sha.slice(0, SHORT_SHA_LENGTH),
              subject: parsedMessage?.subject ?? "(no commit message)",
              body: parsedMessage?.body ?? "",
              authoredAt: Number.isFinite(timestampSeconds)
                ? DateTime.formatIso(DateTime.makeUnsafe(timestampSeconds * 1_000))
                : DateTime.formatIso(DateTime.makeUnsafe(0)),
              files,
            };
          }),
        ),
      { concurrency: 4 },
    );
    return {
      branch: resolved.branch,
      headSha: resolved.headSha,
      ...(resolved.layerBase ? { layerBase: resolved.layerBase } : {}),
      commits,
    };
  });

  const readCommittedChangeContext = Effect.fn("readCommittedChangeContext")(function* (
    cwd: string,
    commit: CommitObjectDetails,
  ) {
    const firstParent = commit.parentShas[0];
    const summaryArgs = firstParent
      ? ["diff", "--stat", "--summary", firstParent, commit.sha, "--"]
      : ["diff-tree", "--root", "--no-commit-id", "--stat", "--summary", "-r", commit.sha];
    const patchArgs = firstParent
      ? ["diff", "--binary", "--full-index", "--patch", firstParent, commit.sha, "--"]
      : [
          "diff-tree",
          "--root",
          "--no-commit-id",
          "--binary",
          "--full-index",
          "--patch",
          "-r",
          commit.sha,
        ];
    const [summary, patch] = yield* Effect.all(
      [
        gitCore.execute({
          operation: "GitManager.readCommittedChangeContext.summary",
          cwd,
          args: summaryArgs,
          maxOutputBytes: 100_000,
        }),
        gitCore.execute({
          operation: "GitManager.readCommittedChangeContext.patch",
          cwd,
          args: patchArgs,
          maxOutputBytes: MAX_COMMIT_MESSAGE_PATCH_BYTES,
        }),
      ],
      { concurrency: "unbounded" },
    );
    if (patch.stdoutTruncated) {
      return yield* new GitManagerError({
        operation: "readCommittedChangeContext",
        cwd,
        detail: `Commit ${commit.sha.slice(0, SHORT_SHA_LENGTH)} exceeds the supported patch size.`,
      });
    }
    return { summary: summary.stdout, patch: patch.stdout };
  });

  const rewriteCommitMessages: GitManager["Service"]["rewriteCommitMessages"] = Effect.fn(
    "rewriteCommitMessages",
  )(function* (input) {
    yield* branchStacks.assertIdle(input.cwd, false);
    const resolved = yield* resolveRewriteableCommitObjects(input.cwd);
    if (resolved.headSha !== input.expectedHeadSha) {
      return yield* new GitManagerError({
        operation: "rewriteCommitMessages",
        cwd: input.cwd,
        detail: "The branch changed after the commit list was loaded. Reopen the dialog and retry.",
      });
    }

    const selectedShas = new Set(input.commitShas);
    if (selectedShas.size !== input.commitShas.length) {
      return yield* new GitManagerError({
        operation: "rewriteCommitMessages",
        cwd: input.cwd,
        detail: "Each selected commit must be unique.",
      });
    }
    const earliestSelectedIndex = resolved.commits.findIndex((commit) =>
      selectedShas.has(commit.sha),
    );
    if (
      earliestSelectedIndex < 0 ||
      input.commitShas.some((sha) => !resolved.commits.some((commit) => commit.sha === sha))
    ) {
      return yield* new GitManagerError({
        operation: "rewriteCommitMessages",
        cwd: input.cwd,
        detail: "One or more selected commits are no longer rewriteable on this branch.",
      });
    }
    const rewrittenRange = resolved.commits.slice(earliestSelectedIndex);
    const signedCommit = rewrittenRange.find((commit) => commit.signed);
    if (signedCommit) {
      return yield* new GitManagerError({
        operation: "rewriteCommitMessages",
        cwd: input.cwd,
        detail: `Commit ${signedCommit.sha.slice(0, SHORT_SHA_LENGTH)} is signed and cannot be safely recreated.`,
      });
    }

    const settings = yield* projectSettingsFor(input).pipe(
      Effect.flatMap(({ settings, projectId }) =>
        providerRegistry.getProviders.pipe(
          Effect.map((providers) => ({
            modelSelection: ServerSettings.resolveSourceControlWriterModelSelection(
              settings,
              providers,
              projectId,
            ),
            projectId,
            style: settings.sourceControlWritingStyle,
            ...(input.instructions ? { instructions: input.instructions } : {}),
          })),
        ),
      ),
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "rewriteCommitMessages",
            cwd: input.cwd,
            detail: "Failed to get server settings.",
            cause,
          }),
      ),
    );
    const stylePolicy = yield* resolveStylePolicy(input.cwd, settings);
    const repositoryInstructions = yield* readRepositoryInstructions(
      input.cwd,
      ".t3code/commit-message.md",
    );
    const policy = repositoryInstructions
      ? {
          ...stylePolicy,
          commitInstructions: [stylePolicy.commitInstructions, repositoryInstructions]
            .filter(Boolean)
            .join("\n\n"),
        }
      : stylePolicy;
    const generationCwd = yield* fileSystem
      .makeTempDirectory({
        prefix: "t3code-commit-message-",
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "rewriteCommitMessages",
              cwd: input.cwd,
              detail: "Failed to create an isolated directory for commit message generation.",
              cause,
            }),
        ),
      );
    const generatedMessages = yield* Effect.gen(function* () {
      const messages = new Map<string, { readonly message: string; readonly subject: string }>();
      for (const commit of resolved.commits) {
        if (!selectedShas.has(commit.sha)) {
          continue;
        }
        const context = yield* readCommittedChangeContext(input.cwd, commit);
        const generated = yield* textGeneration
          .generateCommitMessage({
            cwd: generationCwd,
            branch: resolved.branch,
            stagedSummary: limitContext(context.summary, 8_000),
            stagedPatch: limitContext(context.patch, 50_000),
            ...(policy ? { policy } : {}),
            modelSelection: settings.modelSelection,
          })
          .pipe(
            Effect.map((result) =>
              sanitizeCommitMessage(result, policy?.kind === "conventional_commits"),
            ),
          );
        messages.set(commit.sha, {
          message: formatCommitMessage(generated.subject, generated.body),
          subject: generated.subject,
        });
      }
      return messages;
    }).pipe(
      Effect.ensuring(
        fileSystem
          .remove(generationCwd, { recursive: true, force: true })
          .pipe(Effect.ignore({ log: true })),
      ),
    );

    const [currentHead, currentBranchRef] = yield* Effect.all(
      [
        gitCore.execute({
          operation: "GitManager.rewriteCommitMessages.verifyHead",
          cwd: input.cwd,
          args: ["rev-parse", "HEAD"],
        }),
        gitCore.execute({
          operation: "GitManager.rewriteCommitMessages.branchRef",
          cwd: input.cwd,
          args: ["symbolic-ref", "-q", "HEAD"],
        }),
      ],
      { concurrency: "unbounded" },
    );
    if (currentHead.stdout.trim() !== input.expectedHeadSha) {
      return yield* new GitManagerError({
        operation: "rewriteCommitMessages",
        cwd: input.cwd,
        detail: "The branch changed while messages were being generated. No history was updated.",
      });
    }

    let previousNewSha: string | null = null;
    for (const commit of rewrittenRange) {
      const parents = [...commit.parentShas];
      if (previousNewSha !== null && parents.length > 0) {
        parents[0] = previousNewSha;
      }
      const message = generatedMessages.get(commit.sha)?.message ?? commit.message;
      const result = yield* gitCore.execute({
        operation: "GitManager.rewriteCommitMessages.commitTree",
        cwd: input.cwd,
        args: [
          "commit-tree",
          commit.treeSha,
          ...parents.flatMap((parentSha) => ["-p", parentSha]),
          "-F",
          "-",
        ],
        stdin: message,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: commit.authorName,
          GIT_AUTHOR_EMAIL: commit.authorEmail,
          GIT_AUTHOR_DATE: commit.authorDate,
          GIT_COMMITTER_NAME: commit.committerName,
          GIT_COMMITTER_EMAIL: commit.committerEmail,
          GIT_COMMITTER_DATE: commit.committerDate,
        },
      });
      previousNewSha = result.stdout.trim();
      if (previousNewSha.length === 0) {
        return yield* new GitManagerError({
          operation: "rewriteCommitMessages",
          cwd: input.cwd,
          detail: `Git returned an empty object ID while recreating ${commit.sha.slice(0, SHORT_SHA_LENGTH)}.`,
        });
      }
    }

    const newHeadSha = previousNewSha;
    if (!newHeadSha) {
      return yield* new GitManagerError({
        operation: "rewriteCommitMessages",
        cwd: input.cwd,
        detail: "No commits were recreated.",
      });
    }
    const [oldTree, newTree] = yield* Effect.all(
      [
        gitCore.execute({
          operation: "GitManager.rewriteCommitMessages.oldTree",
          cwd: input.cwd,
          args: ["rev-parse", `${input.expectedHeadSha}^{tree}`],
        }),
        gitCore.execute({
          operation: "GitManager.rewriteCommitMessages.newTree",
          cwd: input.cwd,
          args: ["rev-parse", `${newHeadSha}^{tree}`],
        }),
      ],
      { concurrency: "unbounded" },
    );
    if (oldTree.stdout.trim() !== newTree.stdout.trim()) {
      return yield* new GitManagerError({
        operation: "rewriteCommitMessages",
        cwd: input.cwd,
        detail: "Safety check failed because the recreated HEAD tree does not match the original.",
      });
    }

    yield* gitCore.execute({
      operation: "GitManager.rewriteCommitMessages.updateRef",
      cwd: input.cwd,
      args: [
        "update-ref",
        "--create-reflog",
        "-m",
        "t3: regenerate commit messages",
        currentBranchRef.stdout.trim(),
        newHeadSha,
        input.expectedHeadSha,
      ],
    });
    yield* invalidateStatus(input.cwd);
    return {
      previousHeadSha: input.expectedHeadSha,
      headSha: newHeadSha,
      rewrittenCount: selectedShas.size,
      subjects: resolved.commits.flatMap((commit) => {
        const subject = generatedMessages.get(commit.sha)?.subject;
        return subject === undefined ? [] : [subject];
      }),
    };
  });

  const generatePullRequestDescription: GitManager["Service"]["generatePullRequestDescription"] =
    Effect.fn("GitManager.generatePullRequestDescription")(function* (input) {
      const details = yield* gitCore.statusDetails(input.cwd);
      if (!details.branch && input.reference === undefined) {
        return yield* new GitManagerError({
          operation: "generatePullRequestDescription",
          cwd: input.cwd,
          detail: "Cannot regenerate a change request description from detached HEAD.",
        });
      }
      const headContext = details.branch
        ? yield* resolveBranchHeadContext(input.cwd, {
            branch: details.branch,
            upstreamRef: details.upstreamRef,
          })
        : null;
      const provider = yield* sourceControlProvider(input.cwd);
      const existing =
        input.reference !== undefined
          ? toPullRequestInfo(
              yield* provider.getChangeRequest({
                cwd: input.cwd,
                reference: normalizePullRequestReference(input.reference),
              }),
            )
          : headContext === null
            ? null
            : yield* findOpenPr(input.cwd, headContext);
      if (!existing || existing.state !== "open") {
        return yield* new GitManagerError({
          operation: "generatePullRequestDescription",
          cwd: input.cwd,
          detail:
            input.reference !== undefined
              ? "The selected change request is no longer open."
              : "The current branch has no open change request to update.",
        });
      }
      // Other linked requests can belong to another branch or fork. Read their remote
      // commits without switching branches or moving any local branch refs.
      let refs: { readonly base: string; readonly head: string };
      if (
        headContext === null ||
        !matchesBranchHeadContext(existing, headContext) ||
        existing.isCrossRepository === true
      ) {
        const reference = sourceControlDefinitions.parseChangeRequestUrl(existing.url)?.link;
        const headRepository =
          existing.headRepositoryNameWithOwner ??
          (existing.isCrossRepository ? null : reference?.repository);
        if (!reference || !headRepository) {
          return yield* new GitManagerError({
            operation: "generatePullRequestDescription",
            cwd: input.cwd,
            detail: "Cannot resolve the change request's source repository.",
          });
        }
        const fetchCommit = Effect.fn("GitManager.generatePullRequestDescription.fetchCommit")(
          function* (repository: string, branch: string) {
            const urls = yield* provider.getRepositoryCloneUrls({ cwd: input.cwd, repository });
            const originUrl = yield* gitCore.readConfigValue(input.cwd, "remote.origin.url");
            return yield* fetchBranchCommit(
              input.cwd,
              shouldPreferSshRemote(originUrl) ? urls.sshUrl : urls.url,
              branch,
            );
          },
        );
        refs = {
          base: yield* fetchCommit(reference.repository, existing.baseRefName),
          head: yield* fetchCommit(headRepository, existing.headRefName),
        };
      } else {
        const remoteName = yield* gitCore.resolvePrimaryRemoteName(input.cwd);
        if (remoteName === null) {
          return yield* new GitManagerError({
            operation: "generatePullRequestDescription",
            cwd: input.cwd,
            detail: "Cannot resolve the change request's remote.",
          });
        }
        refs = {
          base: yield* fetchBranchCommit(input.cwd, remoteName, existing.baseRefName),
          head: yield* fetchBranchCommit(
            input.cwd,
            headContext.remoteName ?? remoteName,
            existing.headRefName,
          ),
        };
      }
      const resolved = yield* projectSettingsFor(input).pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "generatePullRequestDescription",
              cwd: input.cwd,
              detail: "Failed to get server settings.",
              cause,
            }),
        ),
      );
      const providers = yield* providerRegistry.getProviders;
      const generated = yield* generatePrContent(
        {
          modelSelection: ServerSettings.resolveSourceControlWriterModelSelection(
            resolved.settings,
            providers,
            input.projectId,
          ),
          projectId: input.projectId,
          style: resolved.settings.sourceControlWritingStyle,
          ...(input.instructions ? { instructions: input.instructions } : {}),
        },
        input.cwd,
        existing.baseRefName,
        existing.headRefName,
        refs,
      );
      return {
        pullRequest: {
          number: existing.number,
          title: existing.title,
          url: existing.url,
          baseBranch: existing.baseRefName,
          headBranch: existing.headRefName,
          state: existing.state,
        },
        title: generated.title,
        body: generated.body,
      };
    });

  const stackStatus = Effect.fn("GitManager.stackStatus")(function* (
    input: {
      readonly cwd: string;
      readonly localOnly?: boolean;
    },
    refresh = false,
  ) {
    const status = yield* branchStacks.inspect(input.cwd);
    if (!status.managed || input.localOnly) return status;
    const layers = yield* Effect.forEach(
      status.layers,
      Effect.fnUntraced(function* (layer) {
        const pr = yield* branchPullRequest(
          { cwd: input.cwd, branch: layer.branch },
          { refresh },
        ).pipe(Effect.orElseSucceed(() => null));
        return {
          ...layer,
          pullRequest: pr ? { number: pr.number, url: pr.url, state: pr.state } : null,
        };
      }),
      { concurrency: 4 },
    );
    return { ...status, layers };
  });
  const syncStackReviewDependencies = Effect.fn("GitManager.syncStackReviewDependencies")(
    function* (
      cwd: string,
      stack: GitStackStatusResult,
      report?: WorkflowProgress.ProgressReporter,
    ) {
      const provider = yield* sourceControlProvider(cwd);
      if (!provider.changeRequestDependencies) return;
      const baseReview = !stack.baseIsDefault
        ? yield* branchPullRequest({ cwd, branch: stack.base }, { refresh: true })
        : null;
      yield* stackReviewDependencies.sync({
        cwd,
        stack,
        ...(report ? { report } : {}),
        ...(baseReview ? { baseReview } : {}),
      });
    },
  );
  const manageStack = Effect.fn("GitManager.manageStack")(function* (input: GitStackManageInput) {
    const initialStatus = yield* branchStacks.inspect(input.cwd);
    const maintain = Effect.fn("GitManager.maintainStack")(function* (
      report?: WorkflowProgress.ProgressReporter,
    ) {
      let stackSteps: readonly GitWorkflowStep[] = [];
      const trackReport: WorkflowProgress.ProgressReporter = (update) => {
        stackSteps = update.steps;
        return report ? report(update) : Effect.void;
      };
      let status = initialStatus;
      if (input.action === "update" && status.needsAdoption) {
        yield* branchStacks.manage({
          ...input,
          action: "adopt",
          base: status.base,
          branches: status.layers.map((layer) => layer.branch),
        });
        status = yield* branchStacks.inspect(input.cwd);
      }
      const splitSteps = WorkflowProgress.reportSteps(
        trackReport,
        (input.splitPoints ?? []).map((sha, index) => ({
          id: sha,
          group: "Split current layer",
          label: `Name layer ${index + 1}`,
          state: "pending" as const,
        })),
      );
      const reservedNames = new Set(input.branches ?? status.layers.map((layer) => layer.branch));
      const nameLayer = Effect.fn("GitManager.nameSplitLayer")(function* (
        base: string,
        tip: string,
      ) {
        yield* splitSteps("Generating layer branch name...", (steps) =>
          steps.map((step) => (step.id === tip ? { ...step, state: "running" } : step)),
        );
        const { settings, projectId } = yield* projectSettingsFor(input).pipe(
          Effect.mapError(
            (cause) =>
              new GitManagerError({
                operation: "manageStack",
                cwd: input.cwd,
                detail: "Failed to get server settings.",
                cause,
              }),
          ),
        );
        const providers = yield* providerRegistry.getProviders;
        const context = yield* gitCore.readRangeContext(input.cwd, base, tip);
        const writerCwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-layer-name-" });
        const suggestion = yield* resolveCommitAndBranchSuggestion({
          cwd: input.cwd,
          writerCwd,
          branch: null,
          context: { stagedSummary: context.diffSummary, stagedPatch: context.diffPatch },
          includeBranch: true,
          settings: {
            projectId,
            style: { ...settings.sourceControlWritingStyle, mode: "custom" },
            modelSelection: ServerSettings.resolveSourceControlWriterModelSelection(
              settings,
              providers,
              projectId,
            ),
          },
        });
        if (!suggestion)
          return yield* new GitManagerError({
            operation: "manageStack",
            cwd: input.cwd,
            detail: "Could not generate a name for this layer.",
          });
        const naming = yield* vcsProjectConfig.resolveBranchNaming({ cwd: input.cwd });
        const localNames = yield* gitCore.listLocalBranchNames(input.cwd);
        const preferred = removeBuiltInFeaturePrefix(
          suggestion.branch ?? sanitizeFeatureBranchName(suggestion.subject),
          naming,
        );
        const name = resolveAutoBranchName([...localNames, ...reservedNames], preferred, naming);
        reservedNames.add(name);
        yield* splitSteps(`Prepared ${name}`, (steps) =>
          steps.map((step) => (step.id === tip ? { ...step, state: "completed" } : step)),
        );
        return name;
      }, Effect.scoped);
      const firstRetained =
        (input.action === "adopt" || input.action === "edit") && input.branches
          ? status.layers.findIndex((layer) => input.branches!.includes(layer.branch))
          : 0;
      const removedParents = firstRetained > 0 ? status.layers.slice(0, firstRetained) : [];
      const mergedParents = yield* Effect.forEach(removedParents, (layer) =>
        branchPullRequest({ cwd: input.cwd, branch: layer.branch }).pipe(
          Effect.map((pr) => (pr?.state === "merged" ? layer.branch : null)),
        ),
      );
      const updated = yield* branchStacks.manage(
        input,
        mergedParents.filter((branch) => branch !== null),
        completePush,
        trackReport,
        (base, tip) =>
          nameLayer(base, tip).pipe(
            Effect.mapError((cause) =>
              isGitManagerError(cause)
                ? cause
                : new GitManagerError({
                    cwd: input.cwd,
                    operation: "manageStack",
                    detail: "Could not generate a branch name for this layer.",
                    cause,
                  }),
            ),
          ),
      );
      if (updated.managed) {
        for (const layer of updated.layers) {
          if (
            input.action !== "update" ||
            status.layers.find((previous) => previous.branch === layer.branch)?.parent !==
              layer.parent
          )
            yield* gitCore.writeConfigValue({
              cwd: input.cwd,
              key: `branch.${layer.branch}.t3-merge-base`,
              value: layer.parent,
            });
          if (
            input.action === "continue" &&
            status.operation?.publishThrough !== undefined &&
            updated.layers.findIndex((item) => item.branch === layer.branch) <=
              updated.layers.findIndex((item) => item.branch === status.operation!.publishThrough)
          ) {
            const pr = yield* branchPullRequest(
              { cwd: input.cwd, branch: layer.branch },
              { refresh: true },
            );
            if (pr?.state === "open") {
              const provider = yield* sourceControlProvider(input.cwd);
              const detail = yield* provider.getChangeRequest({
                cwd: input.cwd,
                reference: pr.url,
              });
              if (detail.baseRefName !== layer.parent) {
                if (!provider.retargetChangeRequest)
                  return yield* new GitManagerError({
                    operation: "manageStack",
                    cwd: input.cwd,
                    detail:
                      "The stack was pushed, but this host cannot retarget its reviews. Update their target branches manually.",
                  });
                yield* provider.retargetChangeRequest({
                  cwd: input.cwd,
                  reference: pr.url,
                  baseBranch: layer.parent,
                });
              }
            }
          }
        }
      }
      if (input.action === "update") {
        yield* invalidateLocalStatus(input.cwd);
        yield* invalidateRemoteStatus(input.cwd);
      } else {
        yield* invalidateStatus(input.cwd);
      }
      const result = updated;
      if (
        input.action === "continue" &&
        status.operation?.publishThrough !== undefined &&
        (yield* sourceControlProvider(input.cwd)).changeRequestDependencies
      ) {
        const steps = stackSteps;
        yield* syncStackReviewDependencies(input.cwd, result, (update) =>
          trackReport({ ...update, steps: [...steps, ...update.steps] }),
        );
      }
      return result;
    });
    if (input.action !== "untrack" && input.action !== "abort")
      return yield* workflowProgress.run(input.cwd, "stack", "Preparing stack...", maintain);
    yield* workflowProgress.clear(input.cwd);
    return yield* maintain();
  }, asUserAction);

  const runStackedAction: GitManager["Service"]["runStackedAction"] = Effect.fn("runStackedAction")(
    function* (input, options) {
      const completeActionPush = Effect.fn("GitManager.completeActionPush")(function* (
        cwd: string,
        branch: string,
        remoteName?: string,
      ) {
        const outcome = yield* Effect.exit(completePush(cwd, branch));
        if (options?.onPush) yield* options.onPush(cwd, branch, remoteName);
        return yield* outcome;
      });
      const progress = yield* createProgressEmitter(input, options);
      const currentPhase = yield* Ref.make<Option.Option<GitActionProgressPhase>>(Option.none());

      const runAction = Effect.fn("runStackedAction.runAction")(function* (): Effect.fn.Return<
        GitRunStackedActionResult,
        GitManagerServiceError
      > {
        // Preserve the tracking ref the user reviewed for force-with-lease. Fetching here could
        // advance that ref immediately before the push and weaken the lease protection.
        const initialStatus = yield* gitCore.statusDetailsLocal(input.cwd);
        if (input.expectedBranch !== undefined && initialStatus.branch !== input.expectedBranch)
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "The branch changed. Refresh source control and try again.",
          });
        const publishing = ["push", "create_pr", "commit_push", "commit_push_pr"].includes(
          input.action,
        );
        const creatingStackLayer =
          input.action === "create_branch" &&
          initialStatus.hasWorkingTreeChanges &&
          !initialStatus.isDefaultBranch &&
          initialStatus.branch !== null;
        let localStack = yield* branchStacks.inspect(input.cwd, publishing || creatingStackLayer);
        if (localStack.operation)
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "A stack update is paused. Continue or abort it from the sidebar first.",
          });
        yield* workflowProgress.clear(input.cwd);
        const layerIndex = localStack.layers.findIndex(
          (layer) => layer.branch === initialStatus.branch,
        );
        const explicitBase =
          !localStack.managed && publishing && initialStatus.branch
            ? ((yield* gitCore.readConfigValue(
                input.cwd,
                `branch.${initialStatus.branch}.t3-merge-base-ref`,
              )) ?? (yield* gitCore.readBranchBase(input.cwd, initialStatus.branch)))
            : null;
        const explicitBranch = explicitBase
          ? yield* gitCore.resolveBranchName(input.cwd, explicitBase)
          : null;
        const respectsExplicitBase =
          (!explicitBranch || explicitBranch === localStack.layers[layerIndex]?.parent) &&
          !(
            explicitBase &&
            localStack.layers.some((layer) => !layer.current && layer.worktreePath !== null)
          );
        const autoTrackingAllowed =
          localStack.managed ||
          (publishing &&
            localStack.layers.length > 1 &&
            (yield* branchStacks.canAutoTrack(
              input.cwd,
              localStack.layers.map((layer) => layer.branch),
            )));
        const actionSettings = yield* projectSettingsFor(input).pipe(
          Effect.mapError(
            (cause) =>
              new GitManagerError({
                operation: "runStackedAction",
                cwd: input.cwd,
                detail: "Failed to get server settings.",
                cause,
              }),
          ),
        );
        if (input.branchName !== undefined && input.featureBranch === false) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "branchName requires feature branch creation.",
          });
        }
        const featureBranch =
          input.branchName !== undefined ||
          input.action === "create_branch" ||
          (input.featureBranch ??
            (actionSettings.settings.createFeatureBranchOnMain &&
              initialStatus.isDefaultBranch &&
              !input.forceWithLease));
        const maintainStack =
          !featureBranch &&
          respectsExplicitBase &&
          autoTrackingAllowed &&
          publishing &&
          layerIndex >= 0 &&
          (localStack.managed || localStack.layers.length > 1);
        const branchOnly =
          input.action === "create_branch" ||
          (featureBranch &&
            input.action === "commit" &&
            initialStatus.branch === null &&
            !initialStatus.hasWorkingTreeChanges);
        const wantsCommit = isCommitAction(input.action) && !branchOnly;
        const upToDateBranch =
          input.action === "create_pr" &&
          initialStatus.hasUpstream &&
          initialStatus.aheadCount === 0
            ? initialStatus.branch
            : null;
        // A current upstream says nothing about a separate push remote, which may lack HEAD.
        const pushTarget = upToDateBranch
          ? yield* gitCore
              .resolvePushTarget(input.cwd, { branch: upToDateBranch, hasUpstream: true })
              .pipe(Effect.orElseSucceed(() => null))
          : null;
        const useLogicalCommits =
          wantsCommit &&
          initialStatus.hasWorkingTreeChanges &&
          (input.splitCommits ?? input.commitMessage === undefined);
        const wantsPush =
          maintainStack ||
          input.action === "push" ||
          input.action === "commit_push" ||
          input.action === "commit_push_pr" ||
          (input.action === "create_pr" &&
            (!initialStatus.hasUpstream ||
              initialStatus.aheadCount > 0 ||
              pushTarget?.viaPushRemote === true));
        const wantsPr = input.action === "create_pr" || input.action === "commit_push_pr";

        if (input.forceWithLease && input.action !== "push" && input.action !== "commit_push") {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "Force push with lease is only supported for push and commit & push actions.",
          });
        }

        if (
          input.splitCommits &&
          (!isCommitAction(input.action) || input.commitMessage !== undefined)
        ) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail:
              "Logical commit splitting is only supported for commit actions without a custom message.",
          });
        }

        const phases: GitActionProgressPhase[] = [
          ...(featureBranch ? (["branch"] as const) : []),
          ...(wantsCommit ? (["commit"] as const) : []),
          ...(wantsPush ? (["push"] as const) : []),
          ...(wantsPr ? (["pr"] as const) : []),
        ];

        yield* progress.emit({
          kind: "action_started",
          phases,
        });

        if (!featureBranch && wantsPush && !initialStatus.branch) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "Cannot push from detached HEAD.",
          });
        }
        if (!featureBranch && wantsPr && !initialStatus.branch) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "Cannot create a pull request from detached HEAD.",
          });
        }

        let branchStep: { status: "created" | "skipped_not_requested"; name?: string };
        let commitMessageForStep = input.commitMessage;
        let preResolvedCommitSuggestion: CommitAndBranchSuggestion | undefined = undefined;

        const textGenerationSettings = yield* Effect.succeed(actionSettings).pipe(
          Effect.flatMap(({ settings, projectId }) =>
            settings.sourceControlWriterModelSelection === null
              ? Effect.succeed({
                  modelSelection: settings.textGenerationModelSelection,
                  projectId,
                  style: settings.sourceControlWritingStyle,
                })
              : providerRegistry.getProviders.pipe(
                  Effect.map((providers) => ({
                    modelSelection: ServerSettings.resolveSourceControlWriterModelSelection(
                      settings,
                      providers,
                      projectId,
                    ),
                    projectId,
                    style: settings.sourceControlWritingStyle,
                  })),
                ),
          ),
          Effect.map((settings) => ({
            ...settings,
            ...(input.instructions ? { instructions: input.instructions } : {}),
          })),
          Effect.mapError(
            (cause) =>
              new GitManagerError({
                operation: "runStackedAction",
                cwd: input.cwd,
                detail: "Failed to get server settings.",
                cause,
              }),
          ),
        );

        if (featureBranch) {
          yield* Ref.set(currentPhase, Option.some("branch"));
          yield* progress.emit({
            kind: "phase_started",
            phase: "branch",
            label: "Preparing feature branch...",
          });
          const result = yield* runFeatureBranchStep(
            textGenerationSettings,
            input.cwd,
            initialStatus.branch,
            input.commitMessage,
            input.filePaths,
            branchOnly || !initialStatus.hasWorkingTreeChanges,
            input.branchName,
          );
          branchStep = result.branchStep;
          if (
            creatingStackLayer &&
            layerIndex === localStack.layers.length - 1 &&
            layerIndex >= 0
          ) {
            localStack = yield* branchStacks.manage({
              cwd: input.cwd,
              action: "adopt",
              expectedBranch: result.branchStep.name,
              base: localStack.base,
              branches: [...localStack.layers.map((layer) => layer.branch), result.branchStep.name],
            });
            yield* gitCore.writeConfigValue({
              cwd: input.cwd,
              key: `branch.${result.branchStep.name}.t3-merge-base`,
              value: initialStatus.branch!,
            });
          }
          commitMessageForStep = initialStatus.hasWorkingTreeChanges
            ? result.resolvedCommitMessage
            : input.commitMessage;
          preResolvedCommitSuggestion = initialStatus.hasWorkingTreeChanges
            ? result.resolvedCommitSuggestion
            : undefined;
        } else {
          branchStep = { status: "skipped_not_requested" as const };
        }

        const currentBranch = branchStep.name ?? initialStatus.branch;
        const commitAction = wantsCommit && isCommitAction(input.action) ? input.action : null;
        const changeRequestTerms =
          wantsPr || maintainStack ? yield* changeRequestTermsFor(input.cwd) : null;
        // A stale or missing origin/HEAD hides the default branch from status, so check here
        // before anything is committed or pushed to it.
        if (wantsPr && changeRequestTerms && !featureBranch && initialStatus.branch) {
          yield* ensurePrHeadIsNotBase(
            input.cwd,
            { ...initialStatus, branch: initialStatus.branch },
            changeRequestTerms.shortLabelWithArticle,
            maintainStack ? localStack.layers[layerIndex]?.parent : undefined,
          );
        }

        if (maintainStack && localStack.needsAdoption) {
          localStack = yield* branchStacks.manage({
            cwd: input.cwd,
            action: "adopt",
            expectedBranch: currentBranch,
            base: localStack.base,
            branches: localStack.layers.map((layer) => layer.branch),
          });
        }
        const commit = useLogicalCommits
          ? yield* progress
              .emit({
                kind: "phase_started",
                phase: "commit",
                label: "Planning logical commits...",
              })
              .pipe(
                Effect.tap(() => Ref.set(currentPhase, Option.some("commit"))),
                Effect.flatMap(() =>
                  runSplitCommitStep(
                    textGenerationSettings,
                    input.cwd,
                    currentBranch,
                    input.filePaths ?? initialStatus.workingTree.files.map((file) => file.path),
                  ),
                ),
              )
          : commitAction
            ? yield* Ref.set(currentPhase, Option.some("commit")).pipe(
                Effect.flatMap(() =>
                  runCommitStep(
                    textGenerationSettings,
                    input.cwd,
                    commitAction,
                    currentBranch,
                    commitMessageForStep,
                    preResolvedCommitSuggestion,
                    input.filePaths,
                    options?.progressReporter,
                    progress.actionId,
                  ),
                ),
              )
            : { status: "skipped_not_requested" as const };
        const commitSummary: GitActionCompletionCommit = commit;

        let stackPr: GitRunStackedActionResult["pr"] = { status: "skipped_not_requested" };
        const publishStack = Effect.fn("GitManager.publishStack")(function* (
          onProgress: WorkflowProgress.ProgressReporter,
        ) {
          let prefix = localStack.layers.slice(0, layerIndex + 1);
          const mergedBranches: string[] = [];
          for (const layer of prefix) {
            const review = yield* branchPullRequest(
              { cwd: input.cwd, branch: layer.branch },
              { refresh: true },
            );
            if (review?.state !== "merged") break;
            mergedBranches.push(layer.branch);
          }
          prefix = prefix.filter((layer) => !mergedBranches.includes(layer.branch));
          let coreSteps: readonly GitWorkflowStep[] = [];
          let reviewSteps: readonly GitWorkflowStep[] = [];
          yield* branchStacks.update(input.cwd, {
            publishThrough: currentBranch!,
            mergedBranches,
            afterPush: (cwd, branch) => completeActionPush(cwd, branch, localStack.remote),
            onProgress: (update) => {
              coreSteps = update.steps;
              return onProgress({ ...update, steps: [...coreSteps, ...reviewSteps] });
            },
            report: (label) => progress.emit({ kind: "phase_started", phase: "push", label }),
          });
          localStack = yield* branchStacks.inspect(input.cwd, false);
          prefix = localStack.layers.slice(
            0,
            localStack.layers.findIndex((layer) => layer.branch === currentBranch) + 1,
          );
          const restore = wantsPr
            ? gitCore.switchRef({
                cwd: input.cwd,
                refName: currentBranch!,
                requireClean: true,
              })
            : Effect.void;
          const knownReviews = new Map<
            string,
            GitStackStatusResult["layers"][number]["pullRequest"]
          >();
          const syncDependencies = Effect.fn("GitManager.publishStackDependencies")(function* () {
            if (!(yield* sourceControlProvider(input.cwd)).changeRequestDependencies) return;
            yield* syncStackReviewDependencies(
              input.cwd,
              {
                ...localStack,
                layers: localStack.layers.map((layer) => ({
                  ...layer,
                  pullRequest: knownReviews.get(layer.branch) ?? null,
                })),
              },
              (update) =>
                onProgress({ ...update, steps: [...coreSteps, ...reviewSteps, ...update.steps] }),
            );
          });
          const reviews = Effect.fn("GitManager.publishStackReviews")(function* () {
            for (const layer of prefix) {
              const existing = !wantsPr
                ? yield* branchPullRequest(
                    { cwd: input.cwd, branch: layer.branch },
                    { refresh: true },
                  )
                : null;
              if (!wantsPr && existing?.state !== "open") continue;
              const startReviewStep = Effect.fn("GitManager.startStackReviewStep")(function* (
                label: string,
              ) {
                reviewSteps = [
                  ...reviewSteps.filter((step) => step.group !== layer.branch),
                  { id: `${layer.branch}:review`, group: layer.branch, label, state: "running" },
                ];
                const message = `${label} for ${layer.branch}...`;
                yield* onProgress({ label: message, steps: [...coreSteps, ...reviewSteps] });
                const phase = wantsPr ? "pr" : "push";
                yield* Ref.set(currentPhase, Option.some(phase));
                yield* progress.emit({ kind: "phase_started", phase, label: message });
              });
              if (wantsPr) {
                yield* gitCore.switchRef({
                  cwd: input.cwd,
                  refName: layer.branch,
                  requireClean: true,
                });
                yield* gitCore.writeConfigValue({
                  cwd: input.cwd,
                  key: `branch.${layer.branch}.t3-merge-base`,
                  value: layer.parent,
                });
              }
              const pr = wantsPr
                ? yield* runPrStep(
                    textGenerationSettings,
                    input.cwd,
                    layer.branch,
                    progress.emit,
                    undefined,
                    layer.parent,
                    () => startReviewStep(`Create ${changeRequestTerms?.shortLabel ?? "review"}`),
                  )
                : {
                    status: "opened_existing" as const,
                    url: existing!.url,
                    number: existing!.number,
                    baseBranch: existing!.baseRef,
                    headBranch: existing!.headRef,
                    title: existing!.title,
                  };
              if (pr.url && pr.number)
                knownReviews.set(layer.branch, { url: pr.url, number: pr.number, state: "open" });
              if (options?.onPullRequest) yield* options.onPullRequest(pr, "stack");
              if (
                (pr.status === "created" || pr.status === "opened_existing") &&
                pr.baseBranch !== layer.parent &&
                pr.url
              ) {
                const provider = yield* sourceControlProvider(input.cwd);
                if (!provider.retargetChangeRequest)
                  return yield* new GitManagerError({
                    operation: "publishStack",
                    cwd: input.cwd,
                    detail: "This host cannot retarget the existing review to its stack parent.",
                  });
                yield* startReviewStep(
                  `Change ${changeRequestTerms?.shortLabel ?? "review"} target`,
                );
                yield* provider.retargetChangeRequest({
                  cwd: input.cwd,
                  reference: pr.url,
                  baseBranch: layer.parent,
                });
              }
              if (wantsPr && layer.branch === currentBranch)
                stackPr = { ...pr, baseBranch: layer.parent };
              const reviewStep = reviewSteps.find((step) => step.group === layer.branch);
              if (reviewStep) {
                reviewSteps = reviewSteps.map((step) =>
                  step.group === layer.branch ? { ...step, state: "completed" } : step,
                );
                yield* onProgress({
                  label: `${reviewStep.label} for ${layer.branch}: completed`,
                  steps: [...coreSteps, ...reviewSteps],
                });
              }
            }
          });
          const outcome = yield* Effect.exit(reviews());
          const dependencies = yield* Effect.exit(syncDependencies());
          if (Exit.isFailure(outcome)) {
            yield* restore.pipe(Effect.ignore);
            return yield* Effect.failCause(outcome.cause);
          }
          if (Exit.isFailure(dependencies)) {
            yield* restore.pipe(Effect.ignore);
            return yield* Effect.failCause(dependencies.cause);
          }
          yield* restore;
          return {
            status: "pushed" as const,
            branch: currentBranch!,
            upstreamBranch: `${localStack.remote}/${currentBranch}`,
          };
        });

        const push = wantsPush
          ? yield* progress
              .emit({
                kind: "phase_started",
                phase: "push",
                label: input.forceWithLease ? "Force pushing with lease..." : "Pushing...",
              })
              .pipe(
                Effect.tap(() => Ref.set(currentPhase, Option.some("push"))),
                Effect.flatMap(
                  (): Effect.Effect<GitRunStackedActionResult["push"], GitManagerServiceError> =>
                    maintainStack
                      ? workflowProgress.run(input.cwd, "stack", "Preparing stack...", publishStack)
                      : localStack.managed && currentBranch
                        ? branchStacks.pushCurrent(input.cwd, currentBranch, input.forceWithLease)
                        : pushCurrentBranch(
                            input.cwd,
                            currentBranch,
                            input.forceWithLease ? { forceWithLease: true } : undefined,
                          ),
                ),
              )
          : { status: "skipped_not_requested" as const };

        const afterPush =
          push.status === "pushed" && !maintainStack && push.branch
            ? completeActionPush(input.cwd, push.branch)
            : Effect.void;
        const runPr: Effect.Effect<GitRunStackedActionResult["pr"], GitManagerServiceError> =
          maintainStack
            ? Effect.succeed(stackPr)
            : wantsPr
              ? progress
                  .emit({
                    kind: "phase_started",
                    phase: "pr",
                    label: `Preparing ${changeRequestTerms?.shortLabel ?? "PR"}...`,
                  })
                  .pipe(
                    Effect.tap(() => Ref.set(currentPhase, Option.some("pr"))),
                    Effect.flatMap(() =>
                      runPrStep(
                        textGenerationSettings,
                        input.cwd,
                        currentBranch,
                        progress.emit,
                        "pushRemote" in push &&
                          typeof push.pushRemote === "string" &&
                          push.upstreamBranch
                          ? { remoteName: push.pushRemote, upstreamRef: push.upstreamBranch }
                          : undefined,
                      ),
                    ),
                  )
              : Effect.succeed({ status: "skipped_not_requested" as const });

        // Wait for both operations even if one fails: an MR creation already in
        // flight should not be interrupted because the local after-push hook failed.
        const [afterPushExit, prExit] = yield* Effect.all(
          [Effect.exit(afterPush), Effect.exit(runPr)],
          { concurrency: "unbounded" },
        );
        if (!maintainStack && Exit.isSuccess(prExit) && options?.onPullRequest)
          yield* options.onPullRequest(prExit.value, "created");
        if (Exit.isFailure(afterPushExit)) {
          return yield* Effect.failCause(afterPushExit.cause);
        }
        if (Exit.isFailure(prExit)) {
          return yield* Effect.failCause(prExit.cause);
        }
        const pr = prExit.value;

        const toast = yield* buildCompletionToast(input.cwd, {
          action: input.action,
          branch: branchStep,
          commit: commitSummary,
          push,
          pr,
        });
        const { subjects: _subjects, ...commitResult } = commitSummary;

        const result = {
          action: input.action,
          branch: branchStep,
          commit: commitResult,
          push,
          pr,
          toast,
        };
        yield* progress.emit({
          kind: "action_finished",
          result,
        });
        return result;
      });

      return yield* runAction().pipe(
        Effect.ensuring(invalidateStatus(input.cwd)),
        Effect.tapError((error) =>
          Effect.flatMap(Ref.get(currentPhase), (phase) =>
            progress.emit({
              kind: "action_failed",
              phase: Option.getOrNull(phase),
              message: error.message,
            }),
          ),
        ),
      );
    },
    asUserAction,
  );

  return GitManager.of({
    createWorktree,
    createFeatureBranch,
    localStatus,
    remoteStatus,
    status,
    branchPullRequest,
    checkedOutPullRequest,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
    resolvePullRequest,
    preparePullRequestThread,
    withActionProgress: workflowProgress.withActivity,
    subscribeWorkflowProgress: ({ cwd }) => workflowProgress.subscribe(cwd),
    stackStatus,
    manageStack,
    listRewriteableCommits,
    rewriteCommitMessages,
    generatePullRequestDescription,
    runStackedAction,
    runCommitWorkflow,
    subscribePullRequestStateChanges: PubSub.subscribe(pullRequestStateChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });
});

export const layer = Layer.effect(GitManager, make);
