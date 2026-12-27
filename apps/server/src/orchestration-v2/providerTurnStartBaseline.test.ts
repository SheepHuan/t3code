import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  SkillId,
  ThreadId,
  TurnItemId,
  type EffectiveSkill,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import type { ProviderAdapterSessionRuntime } from "@t3tools/provider-core/server/ProviderAdapter";
import { matchExplicitManagedSkillInvocation } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ProjectionStore from "./ProjectionStore.ts";
import { findBaselineSourceOrdinal } from "./ProviderTurnStartService.ts";
import { joinWaitingSteers } from "./restartSteerPrompt.ts";

const now = DateTime.makeUnsafe(0);
const threadId = ThreadId.make("baseline");
const instanceId = ProviderInstanceId.make("codex");

function run(
  ordinal: number,
  status: OrchestrationV2Run["status"],
  checkpointId: CheckpointId | null = null,
): OrchestrationV2Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    threadId,
    ordinal,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test-model" },
    providerThreadId: null,
    userMessageId: MessageId.make(`message-${ordinal}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId,
    contextHandoffId: null,
  };
}

const checkpointId = CheckpointId.make("checkpoint-1");
const completed = run(1, "completed", checkpointId);
const cancelled = run(2, "cancelled");
const checkpoint: OrchestrationV2Checkpoint = {
  id: checkpointId,
  threadId,
  scopeId: CheckpointScopeId.make("scope"),
  runId: completed.id,
  nodeId: NodeId.make("node-1"),
  parentCheckpointId: null,
  ordinalWithinScope: 1,
  appRunOrdinal: 1,
  ref: CheckpointRef.make("refs/test/baseline"),
  status: "ready",
  files: [],
  capturedAt: now,
};

function promoted(owner: number, messageOrdinal = 2): OrchestrationV2TurnItem {
  return {
    type: "user_message",
    id: TurnItemId.make(`promoted-${messageOrdinal}`),
    threadId,
    runId: RunId.make(`run-${owner}`),
    messageId: MessageId.make(`message-${messageOrdinal}`),
    createdBy: "user",
    creationSource: "web",
    inputIntent: "promoted_queued_to_steer",
    text: "Queued follow-up",
    attachments: [],
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: messageOrdinal,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: now,
    updatedAt: now,
  };
}

it.effect.each([
  { label: "a queued message steered into the previous run", prompt: promoted(1), expected: 1 },
  { label: "a removed queued message" },
  { label: "a queued message that ran", second: run(2, "completed"), prompt: promoted(1) },
  { label: "a message steered into the starting run", prompt: promoted(3) },
  { label: "a checkpoint capture error", prompt: promoted(1), checkpointStatus: "error" },
  { label: "a failed source run", first: run(1, "failed", checkpointId), prompt: promoted(1) },
])("selects the baseline after $label", ({ first, second, prompt, checkpointStatus, expected }) =>
  Effect.gen(function* () {
    const source = yield* findBaselineSourceOrdinal(
      [first ?? completed, second ?? cancelled],
      { ordinal: 3 },
      (id) =>
        Effect.succeed(prompt?.type === "user_message" && prompt.messageId === id ? prompt : null),
      (id) =>
        Effect.succeed({
          checkpoints:
            id === checkpoint.id
              ? [{ ...checkpoint, status: checkpointStatus === "error" ? "error" : "ready" }]
              : [],
        }),
    );
    assert.equal(source, expected);
  }),
);

const managedReviewSkill: EffectiveSkill = {
  skillId: SkillId.make("skill-review"),
  origin: "managed",
  deliveryMode: "mcp-fallback",
  declaredName: "review",
  invocationName: "review",
  aliases: [],
  description: "Review changes",
  eligible: true,
  enabled: true,
  userInvocable: true,
  disableModelInvocation: false,
  packageDir: "/skills/review",
  digest: null,
};

const makeConversationMessage = (
  id: string,
  text: string,
  attachments: OrchestrationV2ConversationMessage["attachments"] = [],
): OrchestrationV2ConversationMessage => ({
  id: MessageId.make(id),
  threadId,
  role: "user",
  createdBy: "user",
  creationSource: "web",
  text,
  attachments,
  runId: null,
  nodeId: null,
  streaming: false,
  createdAt: now,
  updatedAt: now,
});

it.effect(
  "keeps explicit managed-skill steers unjoined so skill invocation matching survives",
  () =>
    Effect.gen(function* () {
      const activeRun = run(1, "running");
      const firstMessage = makeConversationMessage("message-1", "first");
      const runJoin = (queuedMessage: OrchestrationV2ConversationMessage) => {
        const queuedRun: OrchestrationV2Run = {
          ...run(2, "queued"),
          userMessageId: queuedMessage.id,
          steerWhenReadyRunId: activeRun.id,
        };
        const store = {
          getThreadRecords: () =>
            Effect.succeed({
              thread: { modelSelection: activeRun.modelSelection },
              runs: [queuedRun],
            }),
          getMessagesById: () => Effect.succeed(new Map([[queuedMessage.id, queuedMessage]])),
        } as unknown as ProjectionStore.ProjectionStoreV2["Service"];
        const session = {
          sessionId: ProviderSessionId.make("session-1"),
          driver: ProviderDriverKind.make("opencode"),
          providerInstanceId: instanceId,
        } as unknown as ProviderAdapterSessionRuntime;
        return joinWaitingSteers({
          run: activeRun,
          providerMessage: firstMessage,
          promptText: firstMessage.text,
          attachments: [],
          session,
        }).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, store));
      };

      const dollarSkill = makeConversationMessage("message-dollar", "$review now");
      assert.isNotNull(matchExplicitManagedSkillInvocation(dollarSkill.text, [managedReviewSkill]));
      const dollarResult = yield* runJoin(dollarSkill);
      assert.deepEqual(dollarResult.steers, []);
      assert.equal(dollarResult.promptText, "first");

      const slashWithAttachment = makeConversationMessage("message-slash-att", "/review now", [
        {
          type: "image",
          id: "att-1",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 12,
        },
      ]);
      const slashResult = yield* runJoin(slashWithAttachment);
      assert.deepEqual(slashResult.steers, []);
      assert.equal(slashResult.promptText, "first");

      // Currency amounts and file paths are not skills, so they still join normally.
      const currencyResult = yield* runJoin(makeConversationMessage("message-money", "$50 budget"));
      assert.equal(currencyResult.steers.length, 1);
      assert.equal(currencyResult.promptText, "first\n\n$50 budget");

      const pathResult = yield* runJoin(makeConversationMessage("message-path", "/src/app.ts"));
      assert.equal(pathResult.steers.length, 1);
      assert.equal(pathResult.promptText, "first\n\n/src/app.ts");
    }),
);
