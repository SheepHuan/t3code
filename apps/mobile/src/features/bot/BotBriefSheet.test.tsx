// oxlint-disable t3code/no-mock-soup-in-tests -- renders BotBriefSheet in jsdom against mocked React Native primitives and atom commands.
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    barOverlap: 56,
    targets: [] as ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly settings: Record<string, unknown>;
    }>,
    overviewsByEnv: new Map<EnvironmentId, unknown>(),
    threadShells: [] as ReadonlyArray<unknown>,
    projects: [] as ReadonlyArray<unknown>,
    canManageByEnv: new Map<string, boolean>(),
    commands: {} as Record<string, ReturnType<typeof vi.fn>>,
    appendDraft: vi.fn(),
    alert: vi.fn(),
    confirm: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: ({
    children,
    className,
    style,
  }: {
    children?: ReactNode;
    className?: string;
    style?: Record<string, unknown>;
  }) => (
    <div className={className} style={style as never}>
      {children}
    </div>
  ),
  ScrollView: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityRole,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { readonly selected?: boolean };
  }) => (
    <button
      role={accessibilityRole}
      aria-label={accessibilityLabel}
      aria-selected={accessibilityState?.selected}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: ({
    children,
    automaticOffset,
    behavior,
  }: {
    children?: ReactNode;
    automaticOffset?: boolean;
    behavior?: string;
  }) => (
    <div
      data-testid="keyboard-avoiding"
      data-automatic-offset={String(automaticOffset === true)}
      data-behavior={behavior}
    >
      {children}
    </div>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 20, left: 0 }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) => {
    const labelEntry = (atom as { readonly label?: readonly [string, unknown] } | null | undefined)
      ?.label;
    const label = Array.isArray(labelEntry) ? labelEntry[0] : "";
    if (typeof label === "string" && label.startsWith("mobile-bot:multi-env-permissions:")) {
      const raw = label.slice("mobile-bot:multi-env-permissions:".length);
      const ids = raw === "" ? [] : raw.split("\n");
      return new Map(
        ids.map((id) => [
          id,
          {
            canAct: true,
            canDismiss: true,
            canMutateWorkItem: true,
            canRefreshDelivery: true,
            canCreateMcm: true,
            canSkipRelease: true,
            canConfirmIssueCreate: true,
            canActOnTriage: true,
            canRespondToRuntimeRequest: true,
            canManageSupervision: mocks.canManageByEnv.has(id)
              ? (mocks.canManageByEnv.get(id) ?? false)
              : true,
          },
        ]),
      );
    }
    return true;
  },
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: ({ kind }: { readonly kind: string }) => <i data-machine-kind={kind} />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  AppTextInput: ({
    accessibilityLabel,
    value,
    placeholder,
    editable,
    onChangeText,
    onSubmitEditing,
  }: {
    accessibilityLabel?: string;
    value?: string;
    placeholder?: string;
    editable?: boolean;
    onChangeText?: (value: string) => void;
    onSubmitEditing?: () => void;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      disabled={editable === false}
      value={value}
      onChange={(event) => onChangeText?.(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") onSubmitEditing?.();
      }}
    />
  ),
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    onPress,
    disabled,
    loading,
  }: {
    label: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    loading?: boolean;
  }) => (
    <button disabled={disabled || loading === true} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: mocks.alert,
  confirm: mocks.confirm,
}));
vi.mock("../../components/ui/Menu", () => ({
  Menu: ({
    actions,
    onPressAction,
    children,
  }: {
    actions: ReadonlyArray<{ readonly id?: string; readonly title: string }>;
    onPressAction?: (event: { readonly nativeEvent: { readonly event: string } }) => void;
    children?: ReactNode;
  }) => (
    <div>
      {children}
      {actions.map((action) => (
        <button
          key={action.id ?? action.title}
          data-menu-action={action.id}
          onClick={() => onPressAction?.({ nativeEvent: { event: action.id ?? action.title } })}
        >
          {action.title}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../components/ui/Sheet", () => ({
  Sheet: ({ title, children }: { title?: string; children?: ReactNode }) => (
    <div data-sheet-title={title}>{children}</div>
  ),
}));
vi.mock("../../components/ui/SheetScrollView", () => ({
  SheetScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    accessibilityLabel,
    value,
    disabled,
    onValueChange,
  }: {
    accessibilityLabel?: string;
    value?: boolean;
    disabled?: boolean;
    onValueChange?: (next: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-label={accessibilityLabel}
      aria-checked={value === true}
      disabled={disabled}
      onClick={() => onValueChange?.(!value)}
    >
      {accessibilityLabel}
    </button>
  ),
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "receipt-1" }));
vi.mock("../../components/ui/useBarInset", () => ({
  useBarOverlap: () => mocks.barOverlap,
}));
vi.mock("../../state/bot", () => ({
  useActiveBotTargets: () => mocks.targets,
  useAllConnectedBotOverviews: () => mocks.overviewsByEnv,
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => mocks.projects,
  useQuietThreadShells: () => mocks.threadShells,
}));
vi.mock("../../state/server", () => {
  const token = (kind: string) => ({ kind, permissionAtom: () => ({ kind }) });
  return {
    serverEnvironment: {
      updateSettings: token("updateSettings"),
      ensureBot: token("ensureBot"),
      botWatchdogAction: token("watchdogAction"),
      botRouterDismissInboxItem: token("dismiss"),
      botRouterDismissInboxItems: token("dismissMany"),
      mutateWorkItem: token("mutateWorkItem"),
      refreshWorkItemDelivery: token("refreshDelivery"),
      createWorkItemMcmPlan: token("createWorkItemMcmPlan"),
      botRouterConfirmIssueCreate: token("confirmIssueCreate"),
      botRouterActOnTriage: token("actOnTriage"),
      botRouterOverview: () => token("overview"),
    },
  };
});
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  sessionHasScope: () => true,
  environmentSession: {},
}));
vi.mock("../../state/threads", () => ({
  threadEnvironment: {
    respondToApproval: { kind: "respondApproval" },
    respondToUserInput: { kind: "respondUserInput" },
  },
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- routes commands and records composer drafts inside this sheet test harness.
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (resource: { readonly kind?: string }) =>
    mocks.commands[resource.kind ?? ""] ?? vi.fn(async () => ({ _tag: "Success", value: {} })),
}));
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- records quick handoff and clarify prompts written to the composer draft store.
vi.mock("../../state/use-composer-drafts", () => ({
  appendComposerDraftText: mocks.appendDraft,
  getComposerDraftSnapshot: () => ({ text: "" }),
}));

import { BotBriefSheet } from "./BotBriefSheet";

const ENV_A = EnvironmentId.make("env-a");
const ENV_B = EnvironmentId.make("env-b");
const BOT_A = ThreadId.make("bot-a");
const BOT_B = ThreadId.make("bot-b");
const THREAD_A = ThreadId.make("thread-a");
const PROJECT_A = ProjectId.make("proj-a");

const baseSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  botEnabled: true,
  botGlobalSupervision: true,
  botAutoRemediate: true,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.barOverlap = 56;
  mocks.targets = [
    {
      environmentId: ENV_A,
      label: "Local Mac",
      settings: { ...baseSettings, botName: "Alpha", botThreadId: BOT_A },
    },
    {
      environmentId: ENV_B,
      label: "Build Box",
      settings: { ...baseSettings, botName: "Beta", botThreadId: null },
    },
  ];
  mocks.overviewsByEnv = new Map([
    [
      ENV_A,
      {
        botThreadId: BOT_A,
        inboxItems: [
          {
            id: "triage:a1",
            kind: "triage_proposal",
            targetThreadId: null,
            targetTitle: "Local issue triage",
            laneThreadId: null,
            summary: "",
            detail: null,
            requestId: null,
            createdAt: "2026-01-01T00:00:00Z",
            resolvedAt: null,
            triage: {
              projectId: PROJECT_A,
              projectTitle: "App",
              tracker: "github",
              host: "github.com",
              scope: "repo",
              issueKey: "101",
              displayKey: "#101",
              issueUrl: "https://github.com/acme/app/issues/101",
              title: "Local issue triage",
              problemSummary: "Needs clarity",
              suspectedFiles: [],
              missingInfo: "",
              clarificationPrompt: "",
            },
          },
        ],
        lanes: [],
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ],
    [
      ENV_B,
      {
        botThreadId: null,
        inboxItems: [
          {
            id: "approval:b1",
            kind: "approval",
            targetThreadId: THREAD_A,
            requestThreadId: THREAD_A,
            targetTitle: "Remote deploy approval",
            laneThreadId: null,
            summary: "Approve deploy",
            detail: null,
            requestId: null,
            createdAt: "2026-01-01T00:01:00Z",
            resolvedAt: null,
            approval: {
              requestId: "req-1",
              requestKind: "command",
              prompt: "deploy --prod",
              responseCapability: "live",
            },
          },
        ],
        lanes: [],
        updatedAt: "2026-01-01T00:01:00Z",
      },
    ],
  ]);
  mocks.threadShells = [];
  mocks.projects = [];
  mocks.canManageByEnv = new Map();
  mocks.commands = {};
  mocks.appendDraft.mockClear();
  mocks.alert.mockClear();
  mocks.confirm.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
});

const buttonByText = (text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
    btn.textContent?.includes(text),
  );
const buttonByAria = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

describe("BotBriefSheet", () => {
  it("applies barOverlap header padding, wraps in KeyboardAvoidingView, filters by machine, toggles autonomy, and submits cross-machine handoff", async () => {
    const onClose = vi.fn();
    const onSelectEnvironment = vi.fn();
    const updateSettings = vi.fn(async () => ({ _tag: "Success", value: {} }));
    const ensureBot = vi.fn(async () => ({ _tag: "Success", value: { threadId: BOT_B } }));
    mocks.commands.updateSettings = updateSettings;
    mocks.commands.ensureBot = ensureBot;

    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={BOT_A}
          onClose={onClose}
          onOpenThread={vi.fn()}
          onOpenMemory={vi.fn()}
          onOpenSettings={vi.fn()}
          onSelectEnvironment={onSelectEnvironment}
        />,
      ),
    );

    // Keyboard avoidance + translucent iOS bar overlap padding
    const kav = container.querySelector<HTMLElement>('[data-testid="keyboard-avoiding"]');
    expect(kav?.dataset.automaticOffset).toBe("true");
    expect(kav?.dataset.behavior).toBe("padding");
    const header = container.querySelector<HTMLElement>("div.border-b");
    expect(header?.style.paddingTop).toBe("68px");

    // All machines shows items from both ENV_A and ENV_B; selecting Build Box filters down to ENV_B.
    expect(container.textContent).toContain("Local issue triage");
    expect(container.textContent).toContain("Remote deploy approval");
    act(() => buttonByAria("Build Box, 1 pending")!.click());
    expect(container.textContent).not.toContain("Local issue triage");
    expect(container.textContent).toContain("Remote deploy approval");

    // Brain & routines tab toggles botAutoRemediate on ENV_B.
    act(() => buttonByText("Brain & routines")!.click());
    const autoFixSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Auto-fix issues before reporting"]',
    );
    expect(autoFixSwitch).not.toBeNull();
    await act(async () => autoFixSwitch!.click());
    expect(updateSettings).toHaveBeenCalledWith({
      environmentId: ENV_B,
      input: { patch: { botAutoRemediate: false } },
    });

    // Quick handoff to ENV_B calls ensureBot (botThreadId === null), writes draft, switches env, and closes sheet.
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Quick task handoff"]',
    )!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setValue?.call(input, "Check build box logs");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => buttonByText("Send")!.click());

    expect(ensureBot).toHaveBeenCalledWith({ environmentId: ENV_B, input: {} });
    expect(mocks.appendDraft).toHaveBeenCalledWith(`${ENV_B}:${BOT_B}`, "Check build box logs");
    expect(onSelectEnvironment).toHaveBeenCalledWith(ENV_B);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("dismisses the Brief sheet when Clarify drafts into the already-open Bot thread", async () => {
    const onClose = vi.fn();
    const onOpenThread = vi.fn();
    mocks.commands.actOnTriage = vi.fn(async () => ({
      _tag: "Success",
      value: {
        ok: true,
        action: "clarify",
        threadId: BOT_A,
        laneThreadId: null,
        workItemId: null,
        clarificationPrompt: "Ask user about scope.",
        message: null,
      },
    }));

    act(() =>
      root.render(
        <BotBriefSheet
          activeEnvironmentId={ENV_A}
          currentThreadId={BOT_A}
          onClose={onClose}
          onOpenThread={onOpenThread}
          onOpenMemory={vi.fn()}
          onOpenSettings={vi.fn()}
        />,
      ),
    );

    const clarifyButton = container.querySelector<HTMLButtonElement>(
      'button[data-menu-action="clarify"]',
    )!;
    await act(async () => clarifyButton.click());

    expect(mocks.appendDraft).toHaveBeenCalledWith(`${ENV_A}:${BOT_A}`, "Ask user about scope.");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenThread).not.toHaveBeenCalled();
  });
});
