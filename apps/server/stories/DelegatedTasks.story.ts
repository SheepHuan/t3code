import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const remoteChild = {
  environmentId: EnvironmentId.make("box"),
  threadId: Thread.ref("remote"),
  label: "Box",
};

const askQuestion = (thread: Parameters<typeof Provider.userInputRequest>[0], id: string) => {
  const request = Provider.userInputRequest(thread, { id, responseMode: "message" });
  const questions = [{ id, header: id, question: `Which ${id}?`, options: [] }];
  return Story.emit({
    ...request,
    build: (turn, ctx) =>
      Effect.map(request.build(turn, ctx), (built) => ({
        ...built,
        events: built.events.map((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"
            ? { ...event, turnItem: { ...event.turnItem, questions } }
            : event,
        ),
      })),
  });
};

describe("Spec: Delegated Completion Delivery", () => {
  const story = Story.make({ name: "delegated-completion" });

  const failingSteers = Story.make({
    name: "delegated-failing-steers",
    expectedFailedEffects: ["provider-turn.steer"],
  });

  it.effect("waits for an unread child steer before waking the parent", () => {
    const parent = Thread.ref("steer-parent");
    const child = Thread.ref("steer-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /DIFF_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "review the follow-up")),
      Story.turnStarts(child, "review the follow-up"),
      Story.when(Thread.steer(child, "check the tests too")),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(child, { status: "pending" })),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, "check the tests too"),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.subagents, 2);
        assert.isNull(p.subagents[1]?.result);
      }),
      Story.emit(Provider.assistantMessage(child, "TESTS_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /TESTS_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect("a peer's follow-up to a finished child leaves the settled parent settled", () => {
    const parent = Thread.ref("settled-followup-parent");
    const child = Thread.ref("settled-followup-child");
    const peer = Thread.ref("settled-followup-peer");
    return story(
      Story.runningTurn(parent, "delegate a build"),
      Story.when(Thread.delegate(parent, "build it", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /build it/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "BUILT")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /BUILT/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.settle(parent)),
      Story.call(Provider.unloadThread, { threadId: parent }),
      Story.succeed(Provider.unloadThread),
      Story.when(
        Thread.send(child, "clear the old copies", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: peer,
        }),
      ),
      Story.turnStarts(child, /clear the old copies/),
      Story.projection(parent, (p) => {
        assert.equal(p.thread.settledOverride, "settled");
        assert.equal(p.subagents[1]?.status, "running");
      }),
      Story.emit(Provider.assistantMessage(child, "CLEARED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[1]?.result, "CLEARED");
        assert.equal(p.thread.settledOverride, "settled");
        assert.isNotNull(p.thread.settledAt);
        assert.lengthOf(p.runs, 2);
      }),
    );
  });

  it.effect(
    "wakes an idle parent when an async delegated child finishes and marks delivery delivered",
    () => {
      const parent = Thread.ref("wake-parent");
      const child = Thread.ref("wake-child");
      return story(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /review diff/),

        // Parent finishes its own turn while the child is still running.
        Story.emit(Provider.turnCompleted(parent)),

        // Child produces its answer and completes -> continuation worker automatically wakes parent.
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, /FOUND_BUG_42/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "completed");
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "batches sibling completions into one queued wake, rewrites on partial ack, and cancels once all are acked",
    () => {
      const parent = Thread.ref("batch-parent");
      const first = Thread.ref("batch-first");
      const second = Thread.ref("batch-second");
      return story(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),

        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // First child finishes while parent is running; provider declines live steer -> queues wake.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Second child finishes while wake is queued -> batched into the same queued wake.
        Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
        Story.emit(Provider.turnCompleted(second)),

        Story.runs(parent, ["running", "queued"]),

        // Acknowledging the first child rewrites the queued wake to contain only the second child.
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.projection(parent, (p) => {
          const queuedWake = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queuedWake);
          const wakeMessage = p.messages.find((m) => m.id === queuedWake.userMessageId);
          assert.isDefined(wakeMessage);
          assert.notInclude(wakeMessage.text, "RESULT_ONE");
          assert.include(wakeMessage.text, "RESULT_TWO");
        }),

        // Acknowledging the second child cancels the queued wake completely.
        Story.when(Thread.acknowledgeDelegated(parent, second)),
        Story.runs(parent, ["running", "cancelled"]),
        Story.projection(parent, (p) => {
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect.each(["before", "after"] as const)(
    "wakes the parent for a result that arrives %s a failed steer's result is read",
    (arrives) => {
      const parent = Thread.ref("read-failed-steer-parent");
      const first = Thread.ref("read-failed-steer-first");
      const second = Thread.ref("read-failed-steer-second");
      const secondFinishes = [
        Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
        Story.emit(Provider.turnCompleted(second)),
      ];
      return failingSteers(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),
        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // The provider refuses every attempt to steer the first result into the running turn.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        ...Array.from({ length: 5 }, () => [
          Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
          Story.fail(Provider.steerTurn, Provider.steerError("delivery failed")),
          Story.advance("1 minute"),
        ]).flat(),

        // The parent reads that result itself, such as with task_status.
        ...(arrives === "before" ? secondFinishes : []),
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        ...(arrives === "after" ? secondFinishes : []),

        Story.call(Provider.steerTurn, { threadId: parent, text: /RESULT_TWO/ }),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(parent)),
        Story.projection(parent, (p) => {
          assert.deepEqual(
            p.subagents.map((task) => task.completionDelivery?.state),
            ["acknowledged", "delivered"],
          );
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),
      );
    },
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as idempotent no-ops and never revives disposed",
    () => {
      const parent = Thread.ref("idempotent-parent");
      const child = Thread.ref("idempotent-child");
      return story(
        Story.runningTurn(parent, "start task"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "DONE_JOB")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /DONE_JOB/),
        Story.emit(Provider.turnCompleted(parent)),

        // Repeated acknowledge stays acknowledged.
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "acknowledged");
        }),

        // Repeated dispose stays disposed, and a stale acknowledge after dispose never revives it.
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect.each(["interrupt", "stop"] as const)(
    "[#64596] a shared remote reply survives a turn interrupt but not Stop (%s)",
    (action) => {
      const parent = Thread.ref("shared-reply");
      const answer = RunId.make("run:answer");
      const stop = action === "stop";
      return story(
        Story.runningTurn(parent, "ask about docs"),
        Story.when(Thread.delegate(parent, "docs", { remoteChild })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "ask about tests")),
        Story.turnStarts(parent),
        Story.when(Thread.delegate(parent, "tests", { remoteChild })),

        // Both follow-ups landed in one remote turn. The second caller claims its reply first.
        Story.when(Thread.completeRemoteDelegated(parent, 1, answer, "BOTH_DONE")),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.when(Thread.completeRemoteDelegated(parent, 0, answer, "BOTH_DONE")),
        Story.when(Thread.interrupt(parent, { holdQueue: stop })),
        Story.turnInterrupts(parent),
        ...(stop
          ? []
          : [Story.turnStarts(parent, /BOTH_DONE/), Story.emit(Provider.turnCompleted(parent))]),
        Story.projection(parent, ({ subagents }) => {
          assert.deepEqual(
            subagents.map((task) => task.completionDelivery?.state),
            [stop ? "disposed" : "delivered", "disposed"],
          );
        }),
      );
    },
  );

  it.effect(
    "[#64596] an interrupted wake hands its shared remote reply back to its parent run",
    () => {
      const parent = Thread.ref("shared-wake-reply");
      const answer = RunId.make("run:answer");
      return story(
        Story.runningTurn(parent, "ask about docs and build"),
        Story.when(Thread.delegate(parent, "docs", { remoteChild })),
        Story.when(Thread.delegate(parent, "build", { remoteChild })),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(
          Thread.completeRemoteDelegated(parent, 1, RunId.make("run:build"), "BUILD_DONE"),
        ),
        Story.turnStarts(parent, /BUILD_DONE/),
        Story.when(Thread.delegate(parent, "tests", { remoteChild })),

        // The wake's own follow-up claims the reply that the first run also waits for.
        Story.when(Thread.completeRemoteDelegated(parent, 2, answer, "BOTH_DONE")),
        Story.call(Provider.steerTurn, { threadId: parent, delegatedCompletion: true }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.when(Thread.completeRemoteDelegated(parent, 0, answer, "BOTH_DONE")),
        Story.when(Thread.interrupt(parent, { holdQueue: false })),
        Story.turnInterrupts(parent),
        Story.turnStarts(parent, /BOTH_DONE/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "interrupting a completion wake disposes both cohorts and ignores late child results",
    () => {
      const parent = Thread.ref("interrupt-wake-parent");
      const round1 = Thread.ref("interrupt-wake-round1");
      const round2 = Thread.ref("interrupt-wake-round2");
      return story(
        Story.runningTurn(parent, "kick off round 1"),
        Story.when(Thread.delegate(parent, "round 1", { as: round1, completionWake: "always" })),
        Story.turnStarts(round1, /round 1/),
        Story.emit(Provider.turnCompleted(parent)),

        // Round 1 finishes -> wake run starts on parent and delegates round 2.
        Story.emit(Provider.assistantMessage(round1, "ROUND_1_DONE")),
        Story.emit(Provider.turnCompleted(round1)),
        Story.turnStarts(parent, /ROUND_1_DONE/),
        Story.when(Thread.delegate(parent, "round 2", { as: round2, completionWake: "always" })),
        Story.turnStarts(round2, /round 2/),

        // User interrupts the wake run -> both cohorts are stopped and both tasks are disposed.
        Story.when(Thread.interrupt(parent)),
        Story.turnInterrupts(parent),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.runs[1]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
          assert.equal(p.subagents[1]?.completionDelivery?.state, "disposed");
        }),

        // Round 2 finishes later -> records result while staying disposed and never wakes parent.
        Story.emit(Provider.assistantMessage(round2, "LATE_ROUND_2")),
        Story.emit(Provider.turnCompleted(round2)),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          const late = p.subagents[1];
          assert.equal(late?.status, "completed");
          assert.equal(late?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect.each([
    { action: "interrupting a later turn keeps", stop: false, rows: ["running"] },
    { action: "Stop on a later turn ends", stop: true, rows: ["interrupted"] },
  ])("[#64706] $action the row of a task an earlier turn delegated", ({ stop, rows }) => {
    const parent = Thread.ref(`interrupt-later-parent-${stop}`);
    const child = Thread.ref(`interrupt-later-child-${stop}`);
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /review diff/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "something else")),
      Story.turnStarts(parent, "something else"),

      Story.when(Thread.interrupt(parent, { holdQueue: stop })),
      Story.turnInterrupts(parent),
      ...(stop ? [Story.turnInterrupts(child)] : []),
      Story.runs(parent, ["completed", "interrupted"]),
      Story.projection(parent, (p) => {
        assert.deepEqual(
          p.turnItems.flatMap((item) => (item.type === "subagent" ? [item.status] : [])),
          rows,
        );
      }),
      ...(stop
        ? []
        : [
            Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
            Story.emit(Provider.turnCompleted(child)),
            Story.turnStarts(parent, /DIFF_REVIEWED/),
            Story.emit(Provider.turnCompleted(parent)),
          ]),
    );
  });

  it.effect("waits for a child's self-queued run before settling and waking the parent", () => {
    const parent = Thread.ref("self-queued-parent");
    const child = Thread.ref("self-queued-child");
    return story(
      Story.runningTurn(parent, "delegate multi-step child"),
      Story.when(Thread.delegate(parent, "step 1", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /step 1/),
      Story.emit(Provider.turnCompleted(parent)),

      // Child queues a follow-up on its own thread before finishing step 1.
      Story.when(Thread.queue(child, "step 2")),
      Story.emit(Provider.assistantMessage(child, "INTERMEDIATE_STEP_1")),
      Story.emit(Provider.turnCompleted(child)),

      // Step 2 starts on child; parent's delegated task is still running (not settled on step 1).
      Story.turnStarts(child, "step 2"),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "completed");
      }),

      // Once step 2 finishes, child settles and wakes parent with step 2's final answer.
      Story.emit(Provider.assistantMessage(child, "FINAL_STEP_2")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FINAL_STEP_2/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });
});

/**
 * High-consequence regression guards migrated from DelegatedCompletionDelivery & RestartContinuation.
 */
describe("Regressions: Delegated Completion & Restart Recovery", () => {
  const autoContinueStory = Story.make({
    name: "delegated-restart-regressions-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "delegated-restart-regressions-off",
    continueThreadsAfterServerUpdate: false,
  });

  const receiptStory = Story.make({
    name: "delegated-restart-receipts",
    continueThreadsAfterServerUpdate: false,
    providers: { codex: { driver: "codex", reportsSteerAcceptance: true } },
  });

  it.effect.each([
    { before: "nothing else" },
    { before: "the provider dropping it" },
    { before: "Stop" },
  ])(
    "resends an accepted result unread at a restart once, unless stopped ($before)",
    ({ before }) => {
      const parent = Thread.ref("unread-parent");
      const child = Thread.ref("unread-child");
      const stopped = before === "Stop";
      return receiptStory(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.assistantMessage(child, "REVIEW_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.call(Provider.steerTurn, { threadId: parent, text: /REVIEW_RESULT/ }),
        Story.succeed(Provider.steerTurn),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "delivered");
        }),
        ...(before === "the provider dropping it"
          ? [Story.emit(Provider.noWait(Provider.steerUpdated(parent, { status: "cancelled" })))]
          : []),
        ...(stopped
          ? [
              Story.when(Thread.stop(parent)),
              Story.call(Provider.interruptTurn, { threadId: parent }),
            ]
          : []),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        ...(stopped
          ? []
          : [
              Story.turnStarts(parent, /REVIEW_RESULT/),
              Story.emit(Provider.turnCompleted(parent)),
            ]),
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.runs, stopped ? 1 : 2);
          // Nothing stays pending for a later restart to find.
          assert.deepEqual(
            p.turnItems.flatMap((item) => (item.type === "notification" ? [item.status] : [])),
            stopped ? ["cancelled"] : ["interrupted", "completed"],
          );
        }),
      );
    },
  );

  it.effect(
    "[PR #15323] holds a restart-cancelled child for its continuation's result before waking the parent",
    () => {
      const parent = Thread.ref("hold-child-parent");
      const child = Thread.ref("hold-child-worker");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate resilient worker"),
        Story.when(Thread.delegate(parent, "deep audit", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /deep audit/),
        Story.emit(Provider.turnCompleted(parent)),

        // Server restarts while child is running -> child continues; parent does NOT prematurely settle it.
        Story.reconcile("startup"),
        Story.turnStarts(child),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.status, "running");
          assert.equal(p.runs.length, 1);
        }),

        // Continuation finishes -> parent wakes with the continuation's result.
        Story.emit(Provider.assistantMessage(child, "RESUMED_AUDIT_RESULT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /RESUMED_AUDIT_RESULT/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "[#63204] holds a follow-up whose awaited command a restart cut after a later follow-up",
    () => {
      const parent = Thread.ref("cut-wait-parent");
      const child = Thread.ref("cut-wait-child");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate the build"),
        Story.when(Thread.delegate(parent, "get ready", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /get ready/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "READY")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /READY/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(child, "build and wait")),
        Story.turnStarts(child, "build and wait"),
        Story.emit(
          Provider.backgroundTasks(child, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.assistantMessage(child, "INTERIM")),
        Story.emit(Provider.turnCompleted(child)),

        Story.when(Thread.send(child, "one more note")),
        Story.turnStarts(child, "one more note"),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /NOTED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.reconcile("startup"),
        Story.turnStarts(child, /build/),
        Story.projection(parent, (p) => {
          assert.deepEqual(
            p.subagents.map((task) => task.result),
            ["READY", null, "NOTED"],
          );
        }),
        Story.emit(Provider.assistantMessage(child, "FINAL")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /FINAL/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect.each([
    { asked: "only the first follow-up", first: { required: ["built"] }, second: undefined },
    { asked: "only the second follow-up", first: undefined, second: { required: ["note"] } },
  ])(
    "[#65222] a cut command's rerun owes its own follow-up's result when $asked asked for one",
    ({ first, second }) => {
      const parent = Thread.ref("cut-schema-parent");
      const child = Thread.ref("cut-schema-child");
      return autoContinueStory(
        Story.runningTurn(parent, "delegate the build"),
        Story.when(Thread.delegate(parent, "get ready", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /get ready/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "READY")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /READY/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(
          Thread.send(child, "build and wait", first === undefined ? {} : { outputSchema: first }),
        ),
        Story.turnStarts(child, /build and wait/),
        Story.emit(
          Provider.backgroundTasks(child, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        Story.emit(Provider.assistantMessage(child, "INTERIM")),
        Story.emit(Provider.turnCompleted(child)),

        Story.when(
          Thread.send(child, "one more note", second === undefined ? {} : { outputSchema: second }),
        ),
        Story.turnStarts(child, /one more note/),
        Story.emit(Provider.assistantMessage(child, "NOTED")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /NOTED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.reconcile("startup"),
        Story.turnStarts(child, /build/),
        Story.projection(child, (p) => {
          const rerun = p.runs.find((run) => run.restartContinuationOfRunId !== undefined);
          assert.isDefined(rerun);
          assert.deepEqual(rerun.outputSchema, first);
        }),
        Story.emit(Provider.assistantMessage(child, "FINAL")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /FINAL/),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "[#66954] the answer to a question a restart cut off still owes the turn's result",
    () => {
      const parent = Thread.ref("cut-question-parent");
      const child = Thread.ref("cut-question-child");
      const outputSchema = {
        type: "object",
        properties: { color: { type: "string" } },
        required: ["color"],
      };
      return noContinueStory(
        Story.runningTurn(parent, "delegate the choice"),
        Story.when(Thread.delegate(parent, "get ready", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /get ready/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "READY")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /READY/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(child, "ask for a color", { outputSchema })),
        Story.turnStarts(child, /ask for a color/),
        askQuestion(child, "color"),
        askQuestion(child, "size"),

        Story.reconcile("startup"),
        Story.runs(child, ["completed", "cancelled"]),
        Story.when(Thread.respond(child, "color", { answers: { color: "Teal" } })),
        Story.turnStarts(child, /Which color\?\nTeal/),
        Story.projection(child, (p) => {
          assert.deepEqual(p.runs[2]?.outputSchema, outputSchema);
        }),
        // The turn that owes the result takes the other answer too.
        Story.when(Thread.respond(child, "size", { answers: { size: "Large" } })),
        Story.call(Provider.steerTurn, { threadId: child }),
        Story.succeed(Provider.steerTurn),
        Story.runs(child, ["completed", "cancelled", "running"]),
      );
    },
  );

  it.effect("[#66954] an answer joins the restart continuation that owes the result", () => {
    const thread = Thread.ref("continued-question");
    const outputSchema = { type: "object" };
    return autoContinueStory(
      Story.runningTurn(thread, "get ready"),
      Story.emit(Provider.turnCompleted(thread)),
      Story.when(Thread.send(thread, "ask for a color", { outputSchema })),
      Story.turnStarts(thread, /ask for a color/),
      askQuestion(thread, "color"),
      Story.reconcile("startup"),
      Story.turnStarts(thread, /./),
      Story.when(Thread.respond(thread, "color", { answers: { color: "Teal" } })),
      Story.call(Provider.steerTurn, { threadId: thread }),
      Story.succeed(Provider.steerTurn),
      Story.projection(thread, (p) => {
        assert.lengthOf(p.runs, 3);
        assert.deepEqual(p.runs[2]?.outputSchema, outputSchema);
      }),
    );
  });

  it.effect("[PR #15323] settles a restart-cancelled child when continuation is disabled", () => {
    const parent = Thread.ref("no-cont-child-parent");
    const child = Thread.ref("no-cont-child-worker");
    return noContinueStory(
      Story.runningTurn(parent, "delegate worker"),
      Story.when(Thread.delegate(parent, "work", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /work/),
      Story.emit(Provider.turnCompleted(parent)),

      // Restart with continuation disabled cancels child -> child settles and wakes parent.
      Story.reconcile("startup"),
      Story.turnStarts(parent),
      Story.emit(Provider.turnCompleted(parent)),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "running");
      }),
    );
  });

  it.effect.each([
    { sender: "another child", wakes: false },
    { sender: "a linked peer", wakes: false },
    { sender: "the parent", wakes: true },
    { sender: "the user", wakes: true },
  ])(
    "[#65934] tracks a follow-up from $sender on a finished child and wakes the parent: $wakes",
    ({ sender, wakes }) => {
      const id = sender.replaceAll(" ", "-");
      const parent = Thread.ref(`followup-parent-${id}`);
      const child = Thread.ref(`followup-child-${id}`);
      const from =
        sender === "the user"
          ? {}
          : sender === "a linked peer"
            ? {
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                linkedSender: {
                  environmentId: EnvironmentId.make("box"),
                  threadId: Thread.ref(`followup-linked-peer-${id}`),
                  title: "Box",
                },
              }
            : {
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                senderThreadId:
                  sender === "the parent" ? parent : Thread.ref(`followup-peer-${id}`),
              };
      return noContinueStory(
        Story.runningTurn(parent, "delegate a build"),
        Story.when(Thread.delegate(parent, "build it", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /build it/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.emit(Provider.assistantMessage(child, "BUILT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /BUILT/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(child, "clear the old copies", from)),
        Story.turnStarts(child, /clear the old copies/),
        // The parent still shows the child's work while it runs.
        Story.projection(parent, (p) => {
          assert.lengthOf(p.subagents, 2);
          assert.equal(p.subagents[1]?.status, "running");
        }),
        Story.emit(Provider.assistantMessage(child, "CLEARED")),
        Story.emit(Provider.turnCompleted(child)),
        ...(wakes
          ? [Story.turnStarts(parent, /CLEARED/), Story.emit(Provider.turnCompleted(parent))]
          : []),
        Story.runs(parent, ["completed", "completed", ...(wakes ? ["completed" as const] : [])]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[1]?.status, "completed");
          assert.equal(p.subagents[1]?.result, "CLEARED");
          assert.equal(p.subagents[1]?.completionDelivery?.state, wakes ? "delivered" : "disposed");
        }),
      );
    },
  );

  it.effect.each([{ joined: false }, { joined: true }])(
    "[#65934] a peer follow-up on a stopped parent wakes it only when the user joins: $joined",
    ({ joined }) => {
      const parent = Thread.ref("followup-stopped-parent");
      const child = Thread.ref("followup-stopped-child");
      const peer = Thread.ref("followup-stopped-peer");
      return noContinueStory(
        Story.runningTurn(parent, "delegate a build"),
        Story.when(Thread.delegate(parent, "build it", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /build it/),
        Story.emit(Provider.assistantMessage(child, "BUILT")),
        Story.emit(Provider.turnCompleted(child)),
        Story.when(Thread.stop(parent)),
        Story.call(Provider.interruptTurn, { threadId: parent }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnCompleted(parent)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
        }),
        Story.when(
          Thread.send(child, "peer check", {
            createdBy: "agent",
            creationSource: "mcp",
            senderThreadId: peer,
          }),
        ),
        Story.turnStarts(child, /peer check/),
        Story.projection(parent, (p) => {
          assert.lengthOf(p.subagents, 2);
          assert.equal(p.subagents[1]?.status, "running");
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
        }),
        ...(joined
          ? [
              Story.when(Thread.steer(child, "also lint")),
              Story.call(Provider.steerTurn, { threadId: child }),
              Story.succeed(Provider.steerTurn),
            ]
          : []),
        Story.emit(Provider.assistantMessage(child, "PEER_OK")),
        Story.emit(Provider.turnCompleted(child)),
        ...(joined
          ? [Story.turnStarts(parent, /PEER_OK/), Story.emit(Provider.turnCompleted(parent))]
          : []),
        Story.runs(parent, ["interrupted", ...(joined ? ["completed" as const] : [])]),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[1]?.status, "completed");
          assert.equal(p.subagents[1]?.result, "PEER_OK");
          assert.equal(
            p.subagents[1]?.completionDelivery?.state,
            joined ? "delivered" : "disposed",
          );
          if (!joined) assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
        }),
      );
    },
  );

  it.effect("[#65934] the parent's steer into a peer's follow-up wakes the parent", () => {
    const parent = Thread.ref("followup-steered-parent");
    const child = Thread.ref("followup-steered-child");
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    return noContinueStory(
      Story.runningTurn(parent, "delegate a build"),
      Story.when(Thread.delegate(parent, "build it", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /build it/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "BUILT")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /BUILT/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(
        Thread.send(child, "peer check", {
          ...agent,
          senderThreadId: Thread.ref("followup-steered-peer"),
        }),
      ),
      Story.turnStarts(child, /peer check/),
      Story.when(Thread.steer(child, "also lint", { ...agent, senderThreadId: parent })),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.assistantMessage(child, "LINTED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /LINTED/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });
});
