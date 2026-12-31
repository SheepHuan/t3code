import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";
import { residualNestedRepositories } from "../workspace/residualDirectories.ts";
import {
  CommandId,
  MessageId,
  type ProjectId,
  type VerificationAttempt,
  VerificationError,
  type VerificationReasonCode,
  type VerificationSpec,
  type WorkItem,
  type RunId,
} from "@t3tools/contracts";
import { canonicalRepositoryCloneKey } from "@t3tools/shared/git";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Checkpoints from "../orchestration-v2/CheckpointService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { VerificationDispatchRun } from "../orchestration-v2/managedExecutionThread.ts";
import * as ManagedFolders from "../project/ManagedProjectFolders.ts";
import * as RepositoryIdentity from "../project/RepositoryIdentityResolver.ts";
import * as ProjectFile from "../project/T3ProjectFileLoader.ts";
import * as Setup from "../project/WorktreeSetupTracker.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import { isVerificationError } from "./VerificationCommandApprovals.ts";
import type { StoredRun } from "./VerificationStore.ts";
import { formatReworkFeedback } from "./decide.ts";
import { computeRepoKeyHash } from "./hash.ts";
import { verificationGit } from "./git.ts";
import { evaluateVerificationScope } from "./scopeGuard.ts";

const unsupported = new VerificationError({
  code: "unsupported",
  message:
    "Verification requires one initialized Git repository matching the approved spec, without nested repositories or custom layout.",
});
function causeDetail(cause: unknown, depth = 0): string | null {
  if (!cause || typeof cause !== "object" || depth > 4) return null;
  const record = cause as { detail?: unknown; message?: unknown; cause?: unknown };
  const nested = causeDetail(record.cause, depth + 1);
  if (nested) return nested;
  if (typeof record.detail === "string" && record.detail.trim()) return record.detail.trim();
  if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
  return null;
}

const failure = (reasonCode: VerificationReasonCode, cause?: unknown) =>
  new VerificationError({
    code: "execution",
    reasonCode,
    message: causeDetail(cause) ?? "Verification executor could not complete this attempt.",
    cause,
  });
const blocked = (cause: unknown) =>
  isVerificationError(cause) ? cause : failure("environment_blocked", cause);
const messageFor = (run: StoredRun, sequence: number) =>
  sequence === 1 ? run.initialMessageId : MessageId.make("verification:" + run.id + ":" + sequence);

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const path = yield* Path.Path;
  const configRoot = (yield* ServerConfig.ServerConfig).baseDir;
  const files = yield* ProjectFile.T3ProjectFileLoader;
  const resolver = yield* RepositoryIdentity.RepositoryIdentityResolver;
  const workspace = yield* WorkspaceResolver.WorkspaceRepositoryResolver;
  const launch = yield* ThreadLaunch.ThreadLaunchService;
  const setup = yield* Setup.WorktreeSetupTracker;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const checkpoints = yield* Checkpoints.CheckpointServiceV2;
  const vcs = yield* VcsProcess.VcsProcess;
  const withGit = Effect.provideService(VcsProcess.VcsProcess, vcs);

  const unavailable = (message: string) => new VerificationError({ code: "unsupported", message });
  const inspectProject = Effect.fn("VerificationExecutor.inspectProject")(
    function* (projectId: ProjectId) {
      const project = Option.getOrNull(yield* projects.get(projectId));
      if (!project || project.deletedAt !== null) return yield* unavailable("Project not found.");
      const cwd = yield* fs.realPath(project.workspaceRoot);
      if (yield* ManagedFolders.isScratchWorkspaceRoot(cwd, configRoot, path, fs))
        return yield* unavailable("Scratch projects cannot run verification.");
      const config = Option.getOrNull(yield* files.load(cwd));
      if (config?.worktreeLayout)
        return yield* unavailable("Custom worktree layouts are not supported.");
      const identity = yield* workspace.inspectIfRepository(cwd);
      if (!identity || identity.checkoutRoot !== cwd)
        return yield* unavailable("Open the root of a Git repository to run verification.");
      for (const folder of [
        ...project.trackedFolders.map((f) => f.path),
        ...(project.workspaceConfig?.roots.map((r) => r.sourcePath) ?? []),
      ]) {
        const other = yield* workspace.inspectIfRepository(folder);
        if (other && other.checkoutRoot !== cwd)
          return yield* unavailable("Verification requires a single repository.");
      }
      const resolved = yield* resolver.resolve(cwd, { refresh: true });
      const remote = resolved?.origin?.remoteUrl;
      const key = remote && !resolved?.hasLocalOrigin ? canonicalRepositoryCloneKey(remote) : null;
      const repository = {
        repoKey: ".",
        repoIdentity: { kind: key ? "remote" : "local", canonicalId: key ?? identity.commonDir },
      } as const;
      const head = (yield* verificationGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]).pipe(
        Effect.mapError(() =>
          unavailable("Create an initial Git commit before running verification."),
        ),
      )).trim();
      const entries = yield* verificationGit(cwd, ["ls-files", "--stage", "-z"]);
      const nested = yield* residualNestedRepositories(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (!head) return yield* unsupported;
      if (/(?:^|\0)160000 /.test(entries) || nested.length > 0)
        return yield* unavailable("Nested repositories and submodules are not supported.");
      return { head, identity, repository };
    },
    withGit,
    Effect.mapError((error) => (isVerificationError(error) ? error : unsupported)),
  );

  const admit = Effect.fn("VerificationExecutor.admit")(function* (
    projectId: ProjectId,
    spec: VerificationSpec,
  ) {
    const target = spec.repositories[0];
    if (
      !target ||
      spec.repositories.length !== 1 ||
      spec.checks.some((c) => !/^[-\w.]+$/.test(c.id))
    )
      return yield* unsupported;
    const result = yield* inspectProject(projectId);
    const { repoIdentity } = result.repository;
    if (
      target.repoIdentity.kind !== repoIdentity.kind ||
      target.repoIdentity.canonicalId !== repoIdentity.canonicalId
    )
      return yield* unsupported;
    return result;
  });

  // A crash between publishing the ref and committing the manifest leaves an unrecorded ref.
  const clearUnrecordedRef = Effect.fn("VerificationExecutor.clearUnrecordedRef")(function* (
    run: StoredRun,
    cwd: string,
    sequence: number,
  ) {
    const hash = computeRepoKeyHash(run.frozenSpec.repositories[0]!.repoKey);
    yield* checkpoints.deleteVerificationRefs({
      cwd,
      refs: [`refs/t3/verification/${run.id}/${hash}/attempt-${sequence}`],
    });
  });
  const prepare = Effect.fn("VerificationExecutor.prepare")(
    function* (run: StoredRun, item: WorkItem) {
      const { threadId, launchCommandId, participant } = run;
      if (!threadId || !launchCommandId || !participant)
        return yield* failure("environment_blocked");
      const { identity: source } = yield* admit(item.projectId, run.frozenSpec);
      const baseRef =
        participant.workspaceStrategy.type === "worktree" &&
        participant.workspaceStrategy.baseRef.trim().length > 0
          ? participant.workspaceStrategy.baseRef.trim()
          : "HEAD";
      // Launch empty so even async setup is complete before the agent can edit the baseline.
      const launched = yield* launch.launch({
        commandId: launchCommandId,
        threadId,
        projectId: item.projectId,
        title: item.title,
        modelSelection: participant.modelSelection,
        runtimeMode: participant.runtimeMode,
        interactionMode: participant.interactionMode,
        createdBy: "user",
        creationSource: "server",
        workspaceStrategy: { type: "worktree", baseRef },
        verificationRun: { workItemId: item.id, runId: run.id },
      });
      if (
        launched.threadId !== threadId ||
        launched.projection.thread.verificationRun?.runId !== run.id
      )
        return yield* failure("executor_interfered");
      if (
        launched.resumed &&
        launched.projection.thread.worktreePath &&
        !(yield* setup.get(threadId))
      )
        return yield* failure("environment_blocked");
      const snapshot = yield* setup.stream({ threadId }).pipe(
        Stream.filter((s) => s !== null && s.phase !== "running"),
        Stream.runHead,
        Effect.map(Option.getOrNull),
      );
      if (snapshot?.phase !== "done" || snapshot.stages.some((s) => s.status === "failed"))
        return yield* failure("environment_blocked");
      const thread = yield* threads.getThreadShell(threadId);
      if (!thread?.worktreePath) return yield* failure("environment_blocked");
      const identity = yield* workspace.inspect(thread.worktreePath);
      if (identity.commonDir !== source.commonDir || identity.checkoutRoot === source.checkoutRoot)
        return yield* failure("executor_interfered");
      const hostBindings = [
        { ...run.frozenSpec.repositories[0]!, cwd: identity.checkoutRoot, identity },
      ];
      yield* clearUnrecordedRef(run, identity.checkoutRoot, 0);
      const baselineManifest = yield* checkpoints.captureVerificationManifest({
        repositories: hostBindings,
        runId: run.id,
        sequence: 0,
      });
      return {
        hostBindings,
        baselineManifest,
        baselineBundleSha: baselineManifest.baselineBundleSha,
      };
    },
    withGit,
    Effect.mapError(blocked),
  );

  const dispatch = Effect.fn("VerificationExecutor.dispatch")(function* (
    run: StoredRun,
    item: WorkItem,
    prev: VerificationAttempt | undefined,
  ) {
    const { threadId, projectId } = run;
    const sequence = run.attemptCount + 1;
    const baseMessageId = messageFor(run, sequence);
    if (!threadId || !baseMessageId || !run.participant || (sequence > 1 && !prev))
      return yield* failure("executor_interfered");
    const projection = yield* threads.getThreadProjection(threadId);
    const ownedPrefix = `verification:${run.id}:`;
    const isAttemptMessage = (id: string) =>
      id === baseMessageId || id.startsWith(baseMessageId + ":r");
    if (
      projection.thread.verificationRun?.runId !== run.id ||
      projection.thread.projectId !== projectId ||
      projection.messages.some(
        (m) =>
          m.role === "user" &&
          !m.notification &&
          !m.delegatedCompletion &&
          m.id !== run.initialMessageId &&
          !m.id.startsWith(ownedPrefix),
      ) ||
      projection.runs.some(
        (r) =>
          !isAttemptMessage(r.userMessageId) &&
          ["queued", "starting", "preparing", "running", "waiting"].includes(r.status),
      )
    )
      return yield* failure("executor_interfered");
    const attemptRuns = projection.runs.filter((r) => isAttemptMessage(r.userMessageId));
    const latestRun = attemptRuns.at(-1);
    if (latestRun && latestRun.status !== "interrupted" && latestRun.status !== "cancelled")
      return latestRun.id;
    const messageId = latestRun
      ? MessageId.make(`${baseMessageId}:r${attemptRuns.length}`)
      : baseMessageId;
    const baseText = prev
      ? formatReworkFeedback(prev)
      : [
          item.title,
          item.description,
          ...item.constraints,
          ...item.acceptanceCriteria,
          item.reviewFeedback,
          run.participant.assignment,
        ]
          .filter(Boolean)
          .join("\n");
    const text = latestRun
      ? `Continue the interrupted verification attempt.\n\n${baseText}`
      : baseText;
    const sent = yield* threads
      .sendToThread({
        projectId,
        threadId,
        messageId,
        commandId: CommandId.make(messageId + ":dispatch"),
        text,
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.provideService(VerificationDispatchRun, run.id));
    if (sent.run.userMessageId !== messageId) return yield* failure("executor_interfered");
    return sent.run.id;
  }, Effect.mapError(blocked));

  const interrupt = Effect.fn("VerificationExecutor.interrupt")(function* (run: StoredRun) {
    const { threadId, projectId } = run;
    if (!threadId || run.mode !== "agent_loop") return;
    if (!run.baselineManifest) yield* setup.cancel(threadId);
    const shell = yield* threads.getThreadShell(threadId);
    if (shell?.verificationRun?.runId !== run.id) return;
    const baseMessageId = messageFor(run, run.attemptCount + 1);
    const runId =
      run.executorRunId ??
      (baseMessageId
        ? (yield* threads.getThreadProjection(threadId)).runs.findLast(
            (r) =>
              r.userMessageId === baseMessageId || r.userMessageId.startsWith(baseMessageId + ":r"),
          )?.id
        : undefined);
    if (!runId) return;
    const commandId = CommandId.make("verification:stop:" + runId);
    yield* threads.interruptThread({ projectId, threadId, runId, followRestart: true, commandId });
    yield* threads.stopDelegatedTasks({ threadId, commandId });
  }, Effect.mapError(blocked));
  const wait = Effect.fn("VerificationExecutor.wait")(function* (run: StoredRun, deadline: number) {
    const { threadId, executorRunId: runId, projectId } = run;
    if (!threadId || !runId) return yield* failure("executor_interfered");
    const timeoutMs = deadline - (yield* Clock.currentTimeMillis);
    const result =
      timeoutMs > 0
        ? yield* threads
            .waitForThread({
              threadId,
              projectId,
              runId,
              untilDelegatedWorkSettled: true,
              timeoutMs,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementRunNotFoundError: () => Effect.fail(failure("check_failed")),
              }),
            )
        : null;
    if (!result || result.timedOut) {
      yield* interrupt(run);
      return yield* failure("check_timed_out");
    }
    const settled = result.resultRun ?? result.run;
    if (settled?.status !== "completed") return yield* failure("check_failed");
    return settled.id;
  }, Effect.mapError(blocked));

  const waitCheckpoint = Effect.fn("VerificationExecutor.waitCheckpoint")(
    function* (threadId: NonNullable<StoredRun["threadId"]>, runId: RunId) {
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      const projection = yield* threads.getThreadProjection(threadId);
      const run = projection.runs.find((r) => r.id === runId);
      if (!run || run.status !== "completed") return yield* failure("checkpoint_unavailable");
      const checkpoint =
        projection.checkpoints.find((c) => c.id === run.checkpointId && c.runId === runId) ??
        (yield* threads
          .streamStoredEventsFrom({ threadId, afterSequence, eventType: "checkpoint.captured" })
          .pipe(
            Stream.filter(
              (e) =>
                e.event.type === "checkpoint.captured" &&
                e.event.payload.runId === runId &&
                e.event.payload.nodeId === run.rootNodeId,
            ),
            Stream.map((e) => (e.event.type === "checkpoint.captured" ? e.event.payload : null)),
            Stream.runHead,
            Effect.map(Option.getOrNull),
          ));
      if (checkpoint?.status !== "ready" || checkpoint.conversationOnly)
        return yield* failure("checkpoint_unavailable");
    },
    Effect.mapError((cause) => failure("checkpoint_unavailable", cause)),
  );

  const capture = Effect.fn("VerificationExecutor.capture")(function* (
    run: StoredRun,
    attempt: VerificationAttempt,
  ) {
    const { hostBindings, baselineManifest, threadId, executorRunId } = run;
    if (!hostBindings?.[0] || !baselineManifest) return yield* failure("candidate_incomplete");
    if (run.mode === "agent_loop") {
      if (!threadId || !executorRunId) return yield* failure("checkpoint_unavailable");
      yield* waitCheckpoint(threadId, executorRunId);
    }
    if (!attempt.manifest) yield* clearUnrecordedRef(run, hostBindings[0].cwd, attempt.sequence);
    const manifest =
      attempt.manifest ??
      (yield* checkpoints.captureVerificationManifest({
        repositories: hostBindings,
        runId: run.id,
        sequence: attempt.sequence,
        baseline: baselineManifest,
      }));
    const snapshot = manifest.repoSnapshots[0]!;
    const diff = yield* checkpoints.diffTreesRaw({
      cwd: hostBindings[0].cwd,
      fromTreeSha: snapshot.baselineTreeSha,
      toTreeSha: snapshot.candidateTreeSha,
    });
    const { changedPaths, violatedPaths, hasWritableRepoChanges } = evaluateVerificationScope({
      spec: run.frozenSpec,
      diffs: diff.map((d) => ({ ...d, repoKey: snapshot.repoKey })),
    });
    const reasonCode: VerificationReasonCode | null = violatedPaths.length
      ? "protected_path_changed"
      : run.frozenSpec.requireChanges && !hasWritableRepoChanges
        ? "no_changes"
        : null;
    return { ...attempt, manifest, changedPaths, violatedPaths, reasonCode };
  }, withGit);
  const verify = Effect.fn("VerificationExecutor.verify")(function* (
    run: StoredRun,
    attempt: VerificationAttempt,
  ) {
    if (!run.hostBindings || !attempt.manifest) return yield* failure("candidate_incomplete");
    const result = yield* checkpoints.verifyVerificationManifest({
      repositories: run.hostBindings,
      manifest: attempt.manifest,
    });
    return result.unchanged;
  }, withGit);
  return { inspectProject, admit, prepare, dispatch, wait, interrupt, capture, verify };
});
