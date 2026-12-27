import type { ScopedBotRouterInboxItem } from "@t3tools/client-runtime/bot-inbox";
import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type BotRouterInboxItem,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BotDecisionItem, BotSettledReceiptRow } from "./BotDecisionItem";
import {
  scopedInboxKey,
  type MultiEnvBotInboxActions,
  type MultiEnvBotInboxPermissions,
  type MultiEnvBotSettledReceipt,
} from "./useMultiEnvBotInboxActions";

const ENV_A = EnvironmentId.make("env-mac");
const ENV_B = EnvironmentId.make("env-linux");
const THREAD_A1 = ThreadId.make("thread-a1");
const THREAD_A2 = ThreadId.make("thread-a2");
const THREAD_B1 = ThreadId.make("thread-b1");

const FULL_PERMS: MultiEnvBotInboxPermissions = {
  canAct: true,
  canDismiss: true,
  canMutateWorkItem: true,
  canRefreshDelivery: true,
  canCreateMcm: true,
  canSkipRelease: true,
  canConfirmIssueCreate: true,
  canActOnTriage: true,
  canRespondToRuntimeRequest: true,
  canManageSupervision: true,
};

const READONLY_PERMS: MultiEnvBotInboxPermissions = {
  canAct: false,
  canDismiss: false,
  canMutateWorkItem: false,
  canRefreshDelivery: false,
  canCreateMcm: false,
  canSkipRelease: false,
  canConfirmIssueCreate: false,
  canActOnTriage: false,
  canRespondToRuntimeRequest: false,
  canManageSupervision: false,
};

function makeApprovalScopedItem(input: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly id: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly prompt: string;
}): ScopedBotRouterInboxItem {
  const requestId = RuntimeRequestId.make(`req-${input.id}`);
  const item: BotRouterInboxItem = {
    id: input.id,
    kind: "approval",
    targetThreadId: input.threadId,
    requestThreadId: input.threadId,
    targetTitle: input.title,
    laneThreadId: null,
    summary: `Run ${input.prompt.slice(0, 24)}`,
    detail: null,
    requestId,
    createdAt: "2026-12-27T01:00:00.000Z",
    resolvedAt: null,
    approval: {
      requestId,
      requestKind: "command",
      prompt: input.prompt,
      responseCapability: "live",
    },
  };
  return {
    key: scopedInboxKey(input.environmentId, input.id),
    environmentId: input.environmentId,
    environmentLabel: input.environmentLabel,
    item,
  };
}

function makeActions(overrides?: Partial<MultiEnvBotInboxActions>): MultiEnvBotInboxActions {
  return {
    busyByKey: {},
    pausingKey: null,
    busyGroupKeys: new Set(),
    clearingAllUpdates: false,
    receiptsByKey: {},
    settledReceipts: [],
    actionGuardActive: false,
    guardOnItemSwitch: vi.fn(),
    permissionsFor: (envId) => (envId === ENV_A ? FULL_PERMS : READONLY_PERMS),
    approve: vi.fn(async () => {}),
    decline: vi.fn(async () => {}),
    answerUserInput: vi.fn(async () => {}),
    performWatchdogAction: vi.fn(async () => {}),
    muteThread: vi.fn(async () => {}),
    pauseSupervision: vi.fn(async () => {}),
    dismiss: vi.fn(async () => {}),
    dismissGroup: vi.fn(async () => {}),
    dismissAllUpdates: vi.fn(async () => {}),
    confirmScope: vi.fn(async () => {}),
    refreshDeliveryStatus: vi.fn(async () => {}),
    confirmCreate: vi.fn(async () => {}),
    createMcm: vi.fn(async () => {}),
    skipRelease: vi.fn(async () => {}),
    runTriageAction: vi.fn(async () => {}),
    viewRequirement: vi.fn(),
    openThread: vi.fn(),
    openLane: vi.fn(),
    resolvePrimaryAction: vi.fn(() => null),
    ...overrides,
  };
}

describe("BotDecisionItem safety and multi-machine guardrails", () => {
  it("isolates permissions per machine, blocks blind approval on truncated previews, and routes approval to the owning item", async () => {
    const safeItemA = makeApprovalScopedItem({
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      id: "safe-a",
      threadId: THREAD_A1,
      title: "Run unit tests",
      prompt: "vp test run src/math.test.ts",
    });
    const truncatedItemA = makeApprovalScopedItem({
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      id: "trunc-a",
      threadId: THREAD_A2,
      title: "Run long deploy script",
      prompt: `sh -c "${"x".repeat(1650)}"`,
    });
    const readonlyItemB = makeApprovalScopedItem({
      environmentId: ENV_B,
      environmentLabel: "Linux GPU",
      id: "readonly-b",
      threadId: THREAD_B1,
      title: "Restart GPU worker",
      prompt: "systemctl restart worker",
    });
    const actions = makeActions();

    await using screen = await render(
      <div>
        <BotDecisionItem
          scopedItem={safeItemA}
          index={0}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="t3code"
          branch="feature/bot-ui"
          showEnvironment
          density="compact"
        />
        <BotDecisionItem
          scopedItem={truncatedItemA}
          index={1}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="t3code"
          branch="main"
          showEnvironment
          density="compact"
        />
        <BotDecisionItem
          scopedItem={readonlyItemB}
          index={2}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="gpu-worker"
          branch="main"
          showEnvironment
          density="compact"
        />
      </div>,
    );

    // Machine A safe command renders Allow once and routes strictly to safeItemA.
    const allowButtons = screen.getByRole("button", { name: "Allow once" });
    await expect.element(allowButtons).toBeVisible();
    await userEvent.click(allowButtons);
    expect(actions.approve).toHaveBeenCalledTimes(1);
    expect(actions.approve).toHaveBeenCalledWith(safeItemA);

    // Truncated preview hides Allow once, shows truncation warning, and links to the original thread.
    await expect
      .element(screen.getByText(/Direct approval is disabled to prevent blind approval/i))
      .toBeVisible();
    const inspectButtons = screen.getByRole("button", { name: "Open thread to inspect" });
    await expect.element(inspectButtons.first()).toBeVisible();

    // Machine B lacks runtime-operate permission and must not show Allow once.
    await expect
      .element(screen.getByText(/cannot be approved directly from this view/i))
      .toBeVisible();
  });

  it("disables mutating controls while the 300ms switch guard is active and renders folded receipts with privacy attributes", async () => {
    const safeItemA = makeApprovalScopedItem({
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      id: "guarded-a",
      threadId: THREAD_A1,
      title: "Run lint",
      prompt: "vp run check",
    });
    const actions = makeActions({ actionGuardActive: true });
    const receipt: MultiEnvBotSettledReceipt = {
      id: "receipt-1",
      key: safeItemA.key,
      environmentId: ENV_A,
      environmentLabel: "Mac Studio",
      itemId: safeItemA.item.id,
      actionKind: "approve",
      actionLabel: "Allowed",
      subject: "Run lint",
      targetTitle: "Run lint",
      targetThreadId: THREAD_A1,
      settledAt: Date.parse("2026-12-27T02:34:00.000Z"),
      afterKey: null,
      suppressPending: true,
      itemCreatedAt: safeItemA.item.createdAt,
    };

    await using screen = await render(
      <div>
        <BotDecisionItem
          scopedItem={safeItemA}
          index={0}
          actions={actions}
          existingLaneKeys={new Set()}
          projectTitle="t3code"
          branch="main"
          showEnvironment
          density="editorial"
        />
        <BotSettledReceiptRow receipt={receipt} showEnvironment density="editorial" />
      </div>,
    );

    await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
    await expect.element(screen.getByText("Allowed")).toBeVisible();
    expect(
      screen.container.querySelector('[data-bot-settled-receipt-key="env-mac:guarded-a"]'),
    ).not.toBeNull();
  });
});
