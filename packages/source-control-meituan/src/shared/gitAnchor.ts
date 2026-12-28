import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

export interface GitAnchorCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type GitAnchorRunner = (input: {
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
}) => Effect.Effect<GitAnchorCommandResult, never>;

export interface MergeAnchor {
  readonly mergeCommitSha: string | null;
  readonly mergedAt: string | null;
}

export interface MergeAnchorInput {
  readonly run: GitAnchorRunner;
  readonly remote: string;
  readonly baseBranch: string | null;
  readonly headSha: string | null;
  readonly prNumber: number;
  readonly prTitle: string | null;
  readonly createdAt: string | null;
  readonly supportsStdin: boolean;
}

export interface RemoteMatch {
  readonly name: string;
  readonly url: string;
}

const FIELD_SEPARATOR = "\x1f";
const RECORD_SEPARATOR = "\x1e";
const MAX_FIRST_PARENT_COMMITS = 300;
const SINCE_BUFFER_MS = 24 * 60 * 60 * 1000;

const stripRepoDecorations = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/\\/gu, "/")
    .replace(/\.git$/u, "");

export const normalizeRepositoryPath = (value: string): string => {
  let normalized = stripRepoDecorations(value);
  if (normalized.includes("://")) {
    normalized = normalized.replace(/^[a-z][a-z0-9+.-]*:\/\//u, "");
    normalized = normalized.replace(/^[^@/]+@/u, "");
    const slash = normalized.indexOf("/");
    normalized = slash === -1 ? normalized : normalized.slice(slash + 1);
  } else if (normalized.includes(":") && !normalized.startsWith("/")) {
    const colon = normalized.indexOf(":");
    const slash = normalized.indexOf("/");
    if (slash === -1 || colon < slash) normalized = normalized.slice(colon + 1);
  }
  normalized = normalized
    .replace(/^\/+/u, "")
    .replace(/^scm\//u, "")
    .trim();
  if (normalized.startsWith("git.sankuai.com/")) {
    normalized = normalized.slice("git.sankuai.com/".length);
  }
  return normalized.replace(/\/+$/u, "");
};

export const matchRemoteForRepository = (
  remoteVerboseOutput: string,
  repository: string,
): RemoteMatch | null => {
  const expected = normalizeRepositoryPath(repository);
  if (expected.length === 0) return null;
  let fallback: RemoteMatch | null = null;
  for (const line of remoteVerboseOutput.split(/\r?\n/u)) {
    const match = /^\s*(\S+)\s+(.+?)\s+\((fetch|push)\)\s*$/u.exec(line);
    if (match === null) continue;
    const name = match[1]!;
    const url = match[2]!.trim();
    const remotePath = normalizeRepositoryPath(url);
    if (remotePath !== expected && !remotePath.endsWith(`/${expected}`)) continue;
    if (match[3] === "fetch") return { name, url };
    fallback ??= { name, url };
  }
  return fallback;
};

export const normalizeMergeCommitSha = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim().toLowerCase() ?? "";
  return /^[0-9a-f]{7,64}$/u.test(trimmed) ? trimmed : null;
};

export const normalizeGitTimestamp = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) return null;
  const parsed = Date.parse(trimmed.includes(" ") ? trimmed.replace(" ", "T") : trimmed);
  return Number.isFinite(parsed) ? DateTime.formatIso(DateTime.makeUnsafe(parsed)) : null;
};

export const isRevertSubject = (subject: string): boolean => /^revert/iu.test(subject.trim());

const splitLogRecords = (stdout: string): ReadonlyArray<ReadonlyArray<string>> =>
  stdout
    .split(RECORD_SEPARATOR)
    .map((record) => record.replace(/^[\r\n]+/u, "").replace(/[\r\n]+$/u, ""))
    .filter((record) => record.length > 0)
    .map((record) => record.split(FIELD_SEPARATOR));

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export const matchesPullRequestNumber = (message: string, prNumber: number): boolean => {
  const id = escapeRegExp(String(prNumber));
  return (
    new RegExp(`(?<![0-9A-Za-z_])(?:#|pull request #|PR #)${id}\\b`, "iu").test(message) ||
    new RegExp(`pull-requests/${id}\\b`, "iu").test(message)
  );
};

const normalizePatchSignature = (diff: string): string =>
  diff
    .split(/\r?\n/u)
    .filter(
      (line) => !line.startsWith("index ") && !line.startsWith("--- ") && !line.startsWith("+++ "),
    )
    .map((line) => (line.startsWith("@@") ? "@@" : line.replace(/\s+/gu, "")))
    .join("\n");

const extractPatchId = (output: string): string | null => {
  for (const line of output.split(/\r?\n/u)) {
    const token = line.trim().split(/\s+/u)[0] ?? "";
    if (/^[0-9a-f]{40}$/iu.test(token)) return token.toLowerCase();
  }
  return null;
};

const branchFromBase = (baseBranch: string | null, remote: string): string | null => {
  const trimmed = baseBranch?.trim() ?? "";
  if (trimmed.length === 0) return null;
  const branch = trimmed.startsWith("refs/")
    ? trimmed
    : trimmed.replace(new RegExp(`^${escapeRegExp(remote)}/`, "u"), "");
  if (branch.length === 0 || branch.startsWith("-")) return null;
  return branch;
};

const targetRefCandidates = (remote: string, baseBranch: string | null): ReadonlyArray<string> => {
  const branch = branchFromBase(baseBranch, remote);
  if (branch === null) {
    return [
      `refs/remotes/${remote}/main`,
      `refs/remotes/${remote}/master`,
      `refs/heads/main`,
      `refs/heads/master`,
      `refs/remotes/${remote}/HEAD`,
    ];
  }
  if (branch.startsWith("refs/")) return [branch];
  return [`refs/remotes/${remote}/${branch}`, `refs/heads/${branch}`, branch];
};

const patchKeyFor = (
  input: MergeAnchorInput,
  diff: string,
): Effect.Effect<string | null, never> => {
  if (diff.trim().length === 0) return Effect.succeed(null);
  if (!input.supportsStdin) {
    return Effect.succeed(`normalized:${normalizePatchSignature(diff)}`);
  }
  return input.run({ args: ["patch-id", "--stable"], stdin: diff }).pipe(
    Effect.map((result) => {
      const id = result.exitCode === 0 ? extractPatchId(result.stdout) : null;
      return id !== null ? `patch-id:${id}` : `normalized:${normalizePatchSignature(diff)}`;
    }),
  );
};

export const resolveMergeAnchor = Effect.fn("gitAnchor.resolveMergeAnchor")(function* (
  input: MergeAnchorInput,
) {
  const empty: MergeAnchor = { mergeCommitSha: null, mergedAt: null };
  const head = normalizeMergeCommitSha(input.headSha);
  const exists = (args: ReadonlyArray<string>) =>
    input
      .run({ args })
      .pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.trim().length > 0));
  const output = (args: ReadonlyArray<string>) =>
    input.run({ args }).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout : "")));

  let targetRef: string | null = null;
  for (const candidate of targetRefCandidates(input.remote, input.baseBranch)) {
    if (yield* exists(["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`])) {
      targetRef = candidate;
      break;
    }
  }
  if (targetRef === null) return empty;

  let canonicalHead: string | null = null;
  if (head !== null) {
    const resolved = (yield* output(["rev-parse", "--verify", "--quiet", `${head}^{commit}`]))
      .trim()
      .toLowerCase();
    if (/^[0-9a-f]{40}$/u.test(resolved)) canonicalHead = resolved;
  }

  if (canonicalHead !== null) {
    const ancestor = yield* input.run({
      args: ["merge-base", "--is-ancestor", canonicalHead, targetRef],
    });
    if (ancestor.exitCode === 0) {
      const log = yield* output([
        "log",
        "--merges",
        "--reverse",
        `--format=%H${FIELD_SEPARATOR}%P${FIELD_SEPARATOR}%cI${RECORD_SEPARATOR}`,
        `${canonicalHead}..${targetRef}`,
      ]);
      for (const fields of splitLogRecords(log)) {
        const [sha, parents, committerIso] = fields;
        if (sha === undefined || parents === undefined) continue;
        const parentList = parents.trim().toLowerCase().split(/\s+/u).filter(Boolean);
        if (!parentList.includes(canonicalHead)) continue;
        return {
          mergeCommitSha: normalizeMergeCommitSha(sha),
          mergedAt: normalizeGitTimestamp(committerIso),
        };
      }
      const committer = (yield* output(["show", "-s", "--format=%cI", canonicalHead])).trim();
      return {
        mergeCommitSha: canonicalHead,
        mergedAt: normalizeGitTimestamp(committer),
      };
    }
  }

  const logArgs: Array<string> = [
    "log",
    "--first-parent",
    "-n",
    String(MAX_FIRST_PARENT_COMMITS),
    `--format=%H${FIELD_SEPARATOR}%s${FIELD_SEPARATOR}%b${FIELD_SEPARATOR}%cI${RECORD_SEPARATOR}`,
  ];
  if (input.createdAt !== null) {
    const createdMs = Date.parse(input.createdAt);
    if (Number.isFinite(createdMs)) {
      logArgs.push(
        `--since=${DateTime.formatIso(DateTime.makeUnsafe(createdMs - SINCE_BUFFER_MS))}`,
      );
    }
  }
  logArgs.push(targetRef);
  const history = yield* output(logArgs);
  const records = splitLogRecords(history)
    .map((fields) => ({
      sha: fields[0]?.trim() ?? "",
      subject: fields[1]?.trim() ?? "",
      body: fields[2]?.trim() ?? "",
      committerIso: fields[3]?.trim() ?? "",
    }))
    .filter((record) => record.sha.length > 0);

  for (const record of records) {
    if (isRevertSubject(record.subject)) continue;
    const message = `${record.subject}\n${record.body}`;
    if (!matchesPullRequestNumber(message, input.prNumber)) continue;
    return {
      mergeCommitSha: normalizeMergeCommitSha(record.sha),
      mergedAt: normalizeGitTimestamp(record.committerIso),
    };
  }

  const headline = input.prTitle?.trim() ?? "";
  if (canonicalHead === null || headline.length === 0) return empty;
  const mergeBaseResult = yield* input.run({ args: ["merge-base", canonicalHead, targetRef] });
  const mergeBase = mergeBaseResult.exitCode === 0 ? mergeBaseResult.stdout.trim() : "";
  if (mergeBase.length === 0) return empty;
  const diffResult = yield* input.run({ args: ["diff", mergeBase, canonicalHead] });
  if (diffResult.exitCode !== 0) return empty;
  const prPatchKey = yield* patchKeyFor(input, diffResult.stdout);
  if (prPatchKey === null) return empty;

  for (const record of records) {
    if (isRevertSubject(record.subject)) continue;
    if (record.subject.trim() !== headline) continue;
    const parentCheck = yield* input.run({
      args: ["rev-parse", "--verify", "--quiet", `${record.sha}^`],
    });
    if (parentCheck.exitCode !== 0 || parentCheck.stdout.trim().length === 0) continue;
    const commitDiff = yield* input.run({ args: ["diff", `${record.sha}^`, record.sha] });
    if (commitDiff.exitCode !== 0) continue;
    const commitPatchKey = yield* patchKeyFor(input, commitDiff.stdout);
    if (commitPatchKey !== null && commitPatchKey === prPatchKey) {
      return {
        mergeCommitSha: normalizeMergeCommitSha(record.sha),
        mergedAt: normalizeGitTimestamp(record.committerIso),
      };
    }
  }
  return empty;
});
