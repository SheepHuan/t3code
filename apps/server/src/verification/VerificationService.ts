import * as DateTime from "effect/DateTime";
import {
  CommandId,
  MessageId,
  ThreadId,
  VerificationAttemptId,
  VerificationError,
  VerificationRunId,
  type VerificationAttempt,
  type VerificationInspectProjectInput,
  type VerificationInspectProjectResult,
  type VerificationGetAttemptLogInput,
  type VerificationGetAttemptLogResult,
  type VerificationGetRunInput,
  type VerificationGetRunResult,
  type VerificationListAttemptsResult,
  type VerificationReverifyInput,
  type VerificationRunActionInput,
  type VerificationStartInput,
  type WorkItemError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as WorkItems from "../work-items/WorkItemService.ts";
import * as Checks from "./VerificationChecks.ts";
import { isVerificationError } from "./VerificationCommandApprovals.ts";
import * as Executor from "./VerificationExecutor.ts";
import * as Store from "./VerificationStore.ts";
import * as Materializer from "./VerificationWorkspaceMaterializer.ts";
import { decideVerificationAttempt } from "./decide.ts";

type Query<T = VerificationGetRunResult> = Effect.Effect<T, VerificationError>;
type Action = (input: VerificationRunActionInput) => Query;
type Run = Store.StoredRun;
type Patch = Parameters<Store.VerificationStore["Service"]["transitionRun"]>[0]["patch"];
export class VerificationService extends Context.Service<
  VerificationService,
  {
    readonly start: (input: VerificationStartInput) => Query;
    readonly reverify: (input: VerificationReverifyInput) => Query;
    readonly resume: Action;
    readonly pause: Action;
    readonly cancel: Action;
    readonly inspectProject: (
      input: VerificationInspectProjectInput,
    ) => Query<VerificationInspectProjectResult>;
    readonly getRun: (input: VerificationGetRunInput) => Query;
    readonly listAttempts: (
      input: VerificationGetRunInput,
    ) => Query<VerificationListAttemptsResult>;
    readonly getAttemptLog: (
      input: VerificationGetAttemptLogInput,
    ) => Query<VerificationGetAttemptLogResult>;
    readonly subscribeRun: (
      input: VerificationGetRunInput,
    ) => Stream.Stream<VerificationGetRunResult, VerificationError>;
    readonly recover: Query<void>;
  }
>()("t3/verification/VerificationService") {}

const itemError = (cause: WorkItemError) =>
  new VerificationError({ code: cause.code, message: cause.message, cause });
const conflict = new VerificationError({
  code: "conflict",
  message: "Verification has changed. Refresh the run.",
});
const terminal = (run: Run) => ["passed", "failed", "cancelled"].includes(run.status);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const attemptId = (run: Run, n: number) => VerificationAttemptId.make(run.id + "-" + n);
const make = Effect.gen(function* () {
  const store = yield* Store.VerificationStore;
  const items = yield* WorkItems.WorkItemService;
  const workspaces = yield* Materializer.VerificationWorkspaceMaterializer;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const checks = yield* Checks.make;
  const executor = yield* Executor.make;
  const fibers = yield* FiberMap.make<VerificationRunId, void, never>();
  const updates = yield* PubSub.unbounded<VerificationRunId>();
  const read = Effect.fn("VerificationService.read")(function* (id: VerificationRunId) {
    const run = yield* store.getRun(id);
    if (!run)
      return yield* new VerificationError({
        code: "not_found",
        message: "Verification run not found.",
      });
    return run;
  });
  const changed = Effect.fn("VerificationService.changed")(function* (run: Run) {
    yield* PubSub.publish(updates, run.id);
    yield* items.notifyVerificationChanged();
    return run;
  });
  const transition = Effect.fn("VerificationService.transition")(function* (
    run: Run,
    patch: Patch,
    attempt?: VerificationAttempt,
  ) {
    const update = store.transitionRun({
      runId: run.id,
      expectedVersion: run.version,
      expectedStatus: run.status,
      patch,
    });
    const next = yield* attempt
      ? sql.withTransaction(update.pipe(Effect.tap(() => store.upsertAttempt(attempt)))).pipe(
          Effect.mapError((cause) =>
            isVerificationError(cause)
              ? cause
              : new VerificationError({
                  code: "persistence",
                  message: "Verification transition failed.",
                  cause,
                }),
          ),
        )
      : update;
    return yield* changed(next);
  });
  const finishStop = Effect.fn("VerificationService.finishStop")(function* (run: Run) {
    if (run.status !== "stopping") return run;
    yield* executor.interrupt(run).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Verification interrupt failed during stop", {
          runId: run.id,
          code: error.code,
        }),
      ),
    );
    yield* workspaces.reclaimPendingCleanups(run.id).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Verification cleanup deferred during stop", {
          runId: run.id,
          code: error.code,
        }),
      ),
    );
    return yield* transition(run, {
      status: "cancelled",
      latestReasonCode: run.staleReason === "spec_changed" ? "spec_changed" : "cancelled",
      ...(run.mode === "verify_only" && run.staleReason !== "spec_changed"
        ? { staleReason: "workspace_changed" as const }
        : {}),
      endedAt: iso(yield* Clock.currentTimeMillis),
    });
  });
  const finalize = Effect.fn("VerificationService.finalize")(function* (
    run: Run,
    attempt: VerificationAttempt,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { decision, reasonCode, consecutiveCodeFailures } = decideVerificationAttempt({
      mode: run.mode,
      reasonCode: attempt.reasonCode,
      previousReasonCode: run.latestReasonCode,
      consecutiveCodeFailures: run.consecutiveCodeFailures,
      attemptCount: attempt.sequence,
      budget: run.frozenSpec.budget,
      nowMs,
      deadlineMs: Date.parse(run.deadlineAt),
    });
    const decided: VerificationAttempt = {
      ...attempt,
      phase: "decided",
      decision,
      passed: decision === "accept_for_review",
      reasonCode,
      finishedAt: iso(nowMs),
    };
    if (decision === "stop" || decision === "accept_for_review") {
      const finished = yield* items
        .finishVerification({
          workItemId: run.workItemId,
          runId: run.id,
          expectedRunVersion: run.version,
          attempt: decided,
          status: decision === "stop" ? "failed" : "passed",
        })
        .pipe(Effect.mapError(itemError));
      yield* PubSub.publish(updates, run.id);
      if (run.parentRunId) yield* PubSub.publish(updates, run.parentRunId);
      return finished;
    }
    const advance = decision === "rework" || consecutiveCodeFailures > run.consecutiveCodeFailures;
    return yield* transition(
      run,
      {
        status: decision === "pause" ? "paused" : "agent_running",
        pauseMessage: decision === "pause" ? (attempt.decisionMessage ?? null) : null,
        latestReasonCode: reasonCode,
        consecutiveCodeFailures,
        ...(advance ? { attemptCount: attempt.sequence, executorRunId: null } : {}),
      },
      decided,
    );
  });
  const step = Effect.fn("VerificationService.step")(function* (
    run: Run,
    attempt: VerificationAttempt,
    recovering: boolean,
  ): Effect.fn.Return<Run, VerificationError> {
    const deadline = Math.min(
      Date.parse(run.deadlineAt),
      Date.parse(attempt.startedAt) + run.frozenSpec.budget.attemptTimeoutMinutes * 60000,
    );
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (run.status === "checking" && recovering)
      return yield* finalize(run, { ...attempt, reasonCode: "crash_during_check" });
    if (run.status === "finalizing") {
      if (
        !attempt.reasonCode &&
        (!attempt.manifest || attempt.checks.length !== run.frozenSpec.checks.length)
      )
        return yield* finalize(run, { ...attempt, reasonCode: "candidate_incomplete" });
      if (attempt.manifest && attempt.checks.length > 0 && !(yield* executor.verify(run, attempt)))
        return yield* finalize(run, { ...attempt, reasonCode: "workspace_changed" });
      return yield* finalize(run, attempt);
    }
    if (remaining <= 0) {
      yield* executor.interrupt(run);
      return yield* finalize(run, {
        ...attempt,
        reasonCode:
          (yield* Clock.currentTimeMillis) >= Date.parse(run.deadlineAt)
            ? "budget_exhausted"
            : "check_timed_out",
      });
    }
    switch (run.status) {
      case "queued":
        return yield* transition(run, { status: "preparing" }, attempt);
      case "preparing": {
        yield* checks.authorize(run.projectId, run.frozenSpec);
        if (run.mode === "verify_only")
          return yield* transition(
            run,
            { status: "checkpoint_wait" },
            { ...attempt, phase: "capturing" },
          );
        const item = yield* items.get(run.workItemId).pipe(Effect.mapError(itemError));
        const baseline = yield* executor.prepare(run, item).pipe(
          Effect.timeout(remaining),
          Effect.tapError(() => executor.interrupt(run)),
          Effect.catchTags({
            TimeoutError: () =>
              Effect.fail(
                new VerificationError({
                  code: "execution",
                  reasonCode: "environment_blocked",
                  message: "Project setup timed out.",
                }),
              ),
          }),
        );
        return yield* transition(run, { ...baseline, status: "agent_running" });
      }
      case "agent_running": {
        if (!run.executorRunId) {
          yield* checks.authorize(run.projectId, run.frozenSpec);
          const item = yield* items.get(run.workItemId).pipe(Effect.mapError(itemError));
          const previous = run.attemptCount
            ? yield* store.getAttempt(attemptId(run, run.attemptCount))
            : undefined;
          const executorRunId = yield* executor.dispatch(run, item, previous);
          return yield* transition(run, { executorRunId }, { ...attempt, executorRunId });
        }
        const executorRunId = yield* executor.wait(run, deadline);
        return yield* transition(
          run,
          { status: "checkpoint_wait", executorRunId },
          { ...attempt, executorRunId, phase: "capturing" },
        );
      }
      case "checkpoint_wait": {
        const captured = yield* executor.capture(run, attempt).pipe(
          Effect.timeout(remaining),
          Effect.catchTags({
            TimeoutError: () =>
              Effect.fail(
                new VerificationError({
                  code: "execution",
                  reasonCode: "checkpoint_unavailable",
                  message: "Checkpoint timed out.",
                }),
              ),
          }),
        );
        return yield* transition(
          run,
          { status: captured.reasonCode ? "finalizing" : "checking" },
          { ...captured, phase: "checking" },
        );
      }
      case "checking": {
        const result = yield* checks.execute(run, attempt, deadline);
        return yield* transition(run, { status: "finalizing" }, result);
      }
      default:
        return yield* conflict;
    }
  });
  const drive = Effect.fn("VerificationService.drive")(function* (
    id: VerificationRunId,
    recovering: boolean,
  ) {
    let run = yield* read(id);
    while (!terminal(run) && run.status !== "stopping") {
      if (run.status === "paused") return yield* Effect.never;
      const sequence = run.attemptCount + 1;
      const key = attemptId(run, sequence);
      const attempt: VerificationAttempt = (yield* store.getAttempt(key)) ?? {
        id: key,
        sequence,
        runId: id,
        phase: "editing",
        threadId: run.threadId,
        executorRunId: run.executorRunId,
        manifest: null,
        changedPaths: [],
        violatedPaths: [],
        checks: [],
        passed: null,
        reasonCode: null,
        decision: null,
        decisionMessage: null,
        startedAt: iso(yield* Clock.currentTimeMillis),
        finishedAt: null,
      };
      const current = run;
      run = yield* step(current, attempt, recovering).pipe(
        Effect.catchIf(
          (error) => error.code !== "conflict" && error.code !== "persistence",
          (error) => {
            return finalize(current, {
              ...attempt,
              reasonCode: error.reasonCode ?? "infrastructure_error",
              decisionMessage: error.message,
            });
          },
        ),
      );
      recovering = false;
    }
  });
  const schedule = Effect.fn("VerificationService.schedule")(function* (
    run: Run,
    recovering = false,
  ) {
    if (terminal(run)) return;
    const id = run.id;
    const stop = items.verificationStops.pipe(
      Stream.filter((value) => value === id),
      Stream.runHead,
      Effect.asVoid,
    );
    const worker = Effect.gen(function* () {
      yield* Effect.raceFirst(stop, drive(id, recovering)).pipe(
        Effect.catchTags({
          VerificationError: (error) =>
            error.code === "conflict" ? Effect.void : Effect.fail(error),
        }),
      );
      yield* finishStop(yield* read(id));
    }).pipe(
      Effect.catch((error) =>
        Effect.logError("Verification worker failed", { id, code: error.code }),
      ),
      Effect.asVoid,
      Effect.interruptible,
    );
    yield* FiberMap.run(fibers, id, worker, { onlyIfMissing: true });
  });
  const begin = Effect.fn("VerificationService.begin")(function* (
    input: Omit<VerificationStartInput, "participant"> &
      Partial<Pick<VerificationStartInput, "participant">>,
    parent?: Run,
  ) {
    const item = yield* items.get(input.workItemId).pipe(Effect.mapError(itemError));
    if (
      item.delivery !== undefined ||
      item.specRevision !== input.specRevision ||
      parent?.staleReason === "spec_changed"
    )
      return yield* conflict;
    yield* executor.admit(item.projectId, input.spec);
    yield* checks.authorize(item.projectId, input.spec);
    const id = VerificationRunId.make(yield* random.uuidV4());
    const run = yield* items
      .beginVerification({
        id,
        requestKey: input.commandId,
        projectId: item.projectId,
        workItemId: item.id,
        specRevision: item.specRevision,
        spec: input.spec,
        deadlineAt: iso(
          (yield* Clock.currentTimeMillis) + input.spec.budget.maxWallMinutes * 60000,
        ),
        ...(parent
          ? {
              mode: "verify_only" as const,
              parentRunId: parent.id,
              threadId: parent.threadId,
              hostBindings: parent.hostBindings,
              baselineManifest: parent.baselineManifest,
            }
          : {
              mode: "agent_loop" as const,
              participant: input.participant ?? null,
              threadId: ThreadId.make(yield* random.uuidV4()),
              launchCommandId: CommandId.make("verification:" + id + ":launch"),
              initialMessageId: MessageId.make("verification:" + id + ":1"),
            }),
      })
      .pipe(Effect.mapError(itemError));
    yield* schedule(run, run.id !== id);
    return { run };
  });
  const actionRun = Effect.fn("VerificationService.actionRun")(function* (
    input: VerificationRunActionInput,
    action: VerificationRunActionInput["action"],
  ) {
    const run = yield* read(input.runId);
    if (
      input.action !== action ||
      run.version !== input.expectedVersion ||
      terminal(run) ||
      run.status === "stopping"
    )
      return yield* conflict;
    return run;
  });
  const getRun = Effect.fn("VerificationService.getRun")(function* ({
    runId,
  }: VerificationGetRunInput) {
    return { run: yield* read(runId) };
  });
  return VerificationService.of({
    start: Effect.fn("VerificationService.start")((input) => begin(input)),
    reverify: Effect.fn("VerificationService.reverify")(function* ({ parentRunId, commandId }) {
      const parent = yield* read(parentRunId);
      if (
        parent.status !== "passed" ||
        !parent.baselineManifest ||
        !parent.hostBindings ||
        !parent.threadId
      )
        return yield* conflict;
      return yield* begin(
        {
          commandId,
          workItemId: parent.workItemId,
          specRevision: parent.specRevision,
          spec: parent.frozenSpec,
        },
        parent,
      );
    }),
    pause: Effect.fn("VerificationService.pause")(function* (input) {
      const run = yield* actionRun(input, "pause");
      if (run.status === "paused") return yield* conflict;
      const paused = yield* transition(run, { status: "paused", pauseMessage: "Paused by user." });
      yield* FiberMap.remove(fibers, run.id);
      yield* executor.interrupt(paused).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Verification interrupt failed during pause", {
            runId: paused.id,
            code: error.code,
          }),
        ),
        Effect.ensuring(schedule(paused)),
      );
      return { run: paused };
    }, Effect.uninterruptible),
    resume: Effect.fn("VerificationService.resume")(function* (input) {
      const run = yield* actionRun(input, "resume");
      if (run.status !== "paused" || run.staleReason) return yield* conflict;
      yield* checks.authorize(run.projectId, run.frozenSpec);
      yield* executor.admit(run.projectId, run.frozenSpec);
      const previous = yield* store.getAttempt(attemptId(run, run.attemptCount + 1));
      const nextStatus = !run.baselineManifest
        ? "preparing"
        : run.mode === "verify_only" || previous?.manifest
          ? "checkpoint_wait"
          : "agent_running";
      const next = yield* transition(
        run,
        {
          status: nextStatus,
          pauseMessage: null,
          ...(nextStatus === "agent_running" ? { executorRunId: null } : {}),
        },
        previous
          ? {
              ...previous,
              ...(nextStatus === "agent_running" ? { executorRunId: null } : {}),
              startedAt: iso(yield* Clock.currentTimeMillis),
              manifest: null,
              changedPaths: [],
              violatedPaths: [],
              reasonCode: null,
              decision: null,
              passed: null,
              checks: [],
              finishedAt: null,
            }
          : undefined,
      );
      yield* FiberMap.remove(fibers, run.id);
      yield* schedule(next);
      return { run: next };
    }),
    cancel: Effect.fn("VerificationService.cancel")(function* (input) {
      if (input.action !== "stop") return yield* conflict;
      const run = yield* items.requestVerificationStop(input).pipe(Effect.mapError(itemError));
      yield* FiberMap.remove(fibers, run.id);
      return { run: yield* finishStop(yield* read(run.id)) };
    }, Effect.uninterruptible),
    inspectProject: Effect.fn("VerificationService.inspectProject")(({ projectId }) =>
      executor.inspectProject(projectId).pipe(
        Effect.match({
          onSuccess: ({ repository }) => ({ eligible: true, reason: null, repository }),
          onFailure: ({ message }) => ({ eligible: false, reason: message, repository: null }),
        }),
      ),
    ),
    getRun,
    listAttempts: Effect.fn("VerificationService.listAttempts")(function* (input) {
      yield* read(input.runId);
      return { attempts: yield* store.listAttempts(input) };
    }),
    getAttemptLog: checks.getAttemptLog,
    subscribeRun: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(updates);
          return Stream.fromEffect(getRun(input)).pipe(
            Stream.concat(
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((id) => id === input.runId),
                Stream.mapEffect(() => getRun(input)),
              ),
            ),
            Stream.changesWith((a, b) => a.run.version === b.run.version),
          );
        }),
      ),
    recover: Effect.gen(function* () {
      const pending = yield* store.listActiveRunsForRecovery();
      yield* workspaces
        .reclaimPendingCleanups()
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Verification startup cleanup deferred", { code: error.code }),
          ),
        );
      for (const run of pending) yield* schedule(run, true);
    }),
  });
});
export const layer = Layer.effect(VerificationService, make);
