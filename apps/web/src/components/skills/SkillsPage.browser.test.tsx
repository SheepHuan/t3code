import "../../index.css";

import {
  deriveMergedSkillsRegistry,
  type SkillSyncBridgeStatus,
} from "@t3tools/client-runtime/state/skills";
import { deriveMergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IsoDateTime,
  SkillId,
  TagId,
  type ManagedSkill,
  type SkillDefinition,
  type SkillInstallation,
  type SkillRelease,
  type SkillSnapshot,
  type SkillSyncedState,
  type TagEntity,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useUiStateStore } from "../../uiStateStore";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { SyncedEnvironmentSkillsSettings } from "../settings/SkillsSettings";
import { SidebarNavigationRail } from "../sidebar/SidebarChrome";
import { SIDEBAR_PREFERENCES_KEY } from "../sidebar/sidebarPreferences";
import { SidebarProvider } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { SkillsPage } from "./SkillsPage";
import {
  SkillsWorkbenchOverridesContext,
  type SkillsWorkbenchOverrides,
} from "./skillsWorkbenchOverrides";

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_LINUX = EnvironmentId.make("env-linux");
const ENV_OFFLINE = EnvironmentId.make("env-offline");
const ENV_LEGACY = EnvironmentId.make("env-legacy");
const TAG_DCIM = TagId.make("tag-dcim");
const NOW = IsoDateTime.make("2026-12-20T00:00:00.000Z");

function makeClock(physicalMs: number, environmentId = ENV_MAC) {
  return { physicalMs, logical: 0, environmentId };
}

function makeDefinition(input: {
  readonly id: SkillId;
  readonly name: string;
  readonly description: string;
  readonly digest: string;
  readonly propagation?: SkillDefinition["propagation"]["value"];
  readonly environments?: SkillDefinition["scope"]["value"]["environments"];
  readonly tags?: SkillDefinition["scope"]["value"]["tags"];
}): SkillDefinition {
  const clock = makeClock(1_000);
  return {
    id: input.id,
    createdAt: NOW,
    createdByEnvironmentId: ENV_MAC,
    meta: {
      clock,
      value: {
        name: input.name,
        description: input.description,
        source: {
          kind: "skills",
          sourceId: "community",
          locator: "org/skills",
          requestedSkill: input.name,
        },
        policy: "automatic",
      },
    },
    desiredRelease: {
      clock,
      value: {
        digest: input.digest,
        changeKind: "manual",
        updatedByEnvironmentId: ENV_MAC,
      },
    },
    propagation: { clock, value: input.propagation ?? { mode: "trusted-all" } },
    scope: {
      clock,
      value: {
        environments: input.environments ?? { mode: "all" },
        tags: input.tags ?? { mode: "all" },
      },
    },
    deleted: { clock, value: null },
  };
}

function makeInstallation(
  skillId: SkillId,
  environmentId: EnvironmentId,
  digest: string | null,
  status: SkillInstallation["status"],
  localVersions: ReadonlyArray<string> = digest === null ? [] : [digest],
): SkillInstallation {
  return {
    skillId,
    environmentId,
    installedDigest: digest,
    actualDigest: digest,
    availableUpstreamDigest: null,
    status,
    failureReason: null,
    failureDetail: null,
    localVersions: [...localVersions],
    cliExports: [
      {
        targetId: "directory:shared",
        directory: "/home/user/.agents/skills",
        entryName: "skill",
        exportedDigest: null,
        status: "disabled",
      },
    ],
    lastSyncedAt: NOW,
  };
}

function makeRelease(skillId: SkillId, declaredName: string, digest: string): SkillRelease {
  return {
    skillId,
    digest,
    createdAt: NOW,
    declaredName,
    description: `${declaredName} description`,
    capabilities: {
      hasScripts: true,
      hasReferences: true,
      hasHooks: false,
      disableModelInvocation: true,
      userInvocable: true,
      nativeFeaturesRequired: [],
    },
    fileCount: 2,
    totalBytes: 512,
  };
}

function buildWorkbenchFixture(options?: {
  readonly includeConflict?: boolean;
  readonly includeLegacy?: boolean;
  readonly managedSkills?: ReadonlyArray<ManagedSkill>;
  readonly linuxStatus?: SkillInstallation["status"];
  readonly propagation?: SkillDefinition["propagation"]["value"];
  readonly envScope?: SkillDefinition["scope"]["value"]["environments"];
  readonly permissions?: SkillsWorkbenchOverrides["permissions"];
}) {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  localStorage.removeItem(SIDEBAR_PREFERENCES_KEY);

  const actions = {
    updatePolicyOrScope: vi.fn(async (): Promise<AsyncResult.AsyncResult<unknown, unknown>> =>
      AsyncResult.success({}),
    ),
    resolveConflict: vi.fn(async () => AsyncResult.success({})),
    setCliExport: vi.fn(async () => AsyncResult.success({})),
    readPackageFile: vi.fn(
      async (
        _args?: {
          readonly environmentId: EnvironmentId;
          readonly input: {
            readonly skillId: SkillId;
            readonly digest?: string;
            readonly file?: string;
          };
        },
        _call?: { readonly signal?: AbortSignal },
      ) =>
        AsyncResult.success({
          skillId: SkillId.make("sk-dcim"),
          digest: "dig-dcim-2",
          file: "SKILL.md",
          directory: "/state/skills/versions/sk-dcim/dig-dcim-2",
          text: "---\nname: dcim-triage\n---\n\n# DCIM Triage\nCheck rack alarms first.",
          truncated: false,
          files: ["SKILL.md", "scripts/check.py"],
        }),
    ),
    mutate: vi.fn(async (): Promise<AsyncResult.AsyncResult<unknown, unknown>> =>
      AsyncResult.success({}),
    ),
    inspect: vi.fn(async () => AsyncResult.success(null)),
    setBridgeOptIn: vi.fn(async () => AsyncResult.success({})),
    reconcileNow: vi.fn(async () => AsyncResult.success({})),
  };

  const dcimTag: TagEntity = {
    id: TAG_DCIM,
    name: "dcim",
    normalizedName: "dcim",
    color: "blue",
    sortOrder: 0,
    pinnedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    updatedByEnvironmentId: ENV_MAC,
    deletedAt: null,
    mergedIntoTagId: null,
  };

  const healthyId = SkillId.make("sk-healthy");
  const dcimId = SkillId.make("sk-dcim");
  const localId = SkillId.make("sk-local-only");

  const healthyDef = makeDefinition({
    id: healthyId,
    name: "alpha-healthy",
    description: "Healthy shared skill across all environments",
    digest: "dig-healthy-1",
    ...(options?.propagation !== undefined ? { propagation: options.propagation } : {}),
    ...(options?.envScope !== undefined ? { environments: options.envScope } : {}),
  });
  const dcimDef = makeDefinition({
    id: dcimId,
    name: "dcim-triage",
    description: "DCIM alarm triage runbook",
    digest: "dig-dcim-2",
    tags: { mode: "selected", ids: [TAG_DCIM] },
  });
  const localDef = makeDefinition({
    id: localId,
    name: "local-secret-helper",
    description: "Local-only machine helper",
    digest: "dig-local-1",
    propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
  });

  const macState: SkillSyncedState = {
    environmentId: ENV_MAC,
    definitions: [healthyDef, dcimDef, localDef],
    installations: [
      makeInstallation(healthyId, ENV_MAC, "dig-healthy-1", "installed"),
      makeInstallation(
        dcimId,
        ENV_MAC,
        "dig-dcim-2",
        options?.includeConflict === false ? "installed" : "version-conflict",
        ["dig-dcim-2", "dig-dcim-1"],
      ),
      makeInstallation(localId, ENV_MAC, "dig-local-1", "installed"),
    ],
    releases: [
      makeRelease(healthyId, "alpha-healthy", "dig-healthy-1"),
      makeRelease(dcimId, "dcim-triage", "dig-dcim-2"),
      makeRelease(localId, "local-secret-helper", "dig-local-1"),
    ],
  };

  const linuxState: SkillSyncedState = {
    environmentId: ENV_LINUX,
    definitions: [healthyDef, dcimDef],
    installations: [
      makeInstallation(healthyId, ENV_LINUX, "dig-healthy-1", options?.linuxStatus ?? "installed"),
      makeInstallation(dcimId, ENV_LINUX, "dig-dcim-2", "installed"),
    ],
    releases: [
      makeRelease(healthyId, "alpha-healthy", "dig-healthy-1"),
      makeRelease(dcimId, "dcim-triage", "dig-dcim-2"),
    ],
  };

  const registry = deriveMergedSkillsRegistry([macState, linuxState], {
    legacyEnvironmentIds: options?.includeLegacy ? [ENV_LEGACY] : [],
  });
  const tagRegistry = deriveMergedTagRegistry([{ tags: [dcimTag], repositoryTags: [] }]);
  const bridgeStatus: SkillSyncBridgeStatus = {
    running: false,
    lastReconciledAt: NOW,
    activeTransfer: null,
    pendingEnvironmentIds: [],
    legacyEnvironmentIds: options?.includeLegacy ? [ENV_LEGACY] : [],
    lastError: null,
  };
  const legacySnapshot: SkillSnapshot = {
    sources: [
      {
        id: "community",
        label: "Git / HTTP",
        kind: "skills",
        enabled: true,
        executable: "",
        registry: "https://registry.npmjs.org",
      },
    ],
    skills: [...(options?.managedSkills ?? [])],
    customTargets: [],
    targets: [
      {
        id: "directory:shared",
        label: "Shared skills",
        directory: "/home/user/.agents/skills",
        enabled: true,
      },
    ],
    operation: null,
    lastFailure: null,
    discovered: [
      {
        name: "unmanaged-local-tool",
        description: "Discovered local helper outside managed library",
        provider: "Shared skills",
        path: "/home/user/.agents/skills/unmanaged-local-tool/SKILL.md",
        external: false,
        targetIds: ["directory:shared"],
      },
    ],
  };

  const overrides: SkillsWorkbenchOverrides = {
    registry,
    tagRegistry,
    bridgeStatus,
    environments: [
      { environmentId: ENV_MAC, label: "MacBook Pro", connected: true },
      { environmentId: ENV_LINUX, label: "GM3Pro", connected: true },
    ],
    environmentLabels: new Map<EnvironmentId, string>([
      [ENV_MAC, "MacBook Pro"],
      [ENV_LINUX, "GM3Pro"],
      [ENV_OFFLINE, "Offline Server"],
      [ENV_LEGACY, "Legacy Box"],
    ]),
    actions: actions as unknown as NonNullable<SkillsWorkbenchOverrides["actions"]>,
    legacySnapshots: new Map<EnvironmentId, SkillSnapshot>([
      [ENV_MAC, legacySnapshot],
      [ENV_LINUX, legacySnapshot],
    ]),
    bridgeOptInByEnvironment: new Map<EnvironmentId, boolean>([
      [ENV_MAC, false],
      [ENV_LINUX, true],
    ]),
    permissions: options?.permissions ?? {
      canManage: true,
      canUpdatePolicy: true,
      canResolveConflict: true,
      canSetCliExport: true,
      canSetBridgeOptIn: true,
      canReadPackageFile: true,
    },
  };

  return { overrides, actions, registry };
}

async function useDesktopViewport(): Promise<AsyncDisposable> {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return {
    [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height),
  };
}

it("shows the sidebar skills shortcut with a warning indicator only when conflicts or failures exist", async () => {
  const conflictFixture = buildWorkbenchFixture({ includeConflict: true });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="h-96">
          <SidebarNavigationRail mergedSkillsRegistry={conflictFixture.registry} />
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );

  const skillsButton = screen.getByRole("button", { name: "Skills" });
  await expect.element(skillsButton).toBeVisible();
  const skillsItem = screen.container.querySelector('[data-shortcut="skills"]');
  expect(skillsItem?.querySelector('[data-shortcut-indicator="warning"]')).not.toBeNull();

  const healthyFixture = buildWorkbenchFixture({ includeConflict: false });
  await screen.rerender(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <div className="h-96">
          <SidebarNavigationRail mergedSkillsRegistry={healthyFixture.registry} />
        </div>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  const healthySkillsItem = screen.container.querySelector('[data-shortcut="skills"]');
  expect(healthySkillsItem?.querySelector('[data-shortcut-indicator="warning"]')).toBeNull();
});

it("aggregates same-name skills across environments into one row with environment chips and opens details with inline tag editing, conflict actions, files, and versions", async () => {
  await using _viewport = await useDesktopViewport();
  const bannerMacId = SkillId.make("sk-banner-mac");
  const bannerLinuxId = SkillId.make("sk-banner-linux");
  const bannerMacDef = makeDefinition({
    id: bannerMacId,
    name: "banner-design",
    description: "Design banners for social and web",
    digest: "dig-banner-1",
    environments: { mode: "selected", ids: [ENV_MAC] },
  });
  const bannerLinuxDef = makeDefinition({
    id: bannerLinuxId,
    name: "banner-design",
    description: "Design banners for social and web",
    digest: "dig-banner-1",
    environments: { mode: "selected", ids: [ENV_LINUX] },
  });

  const {
    overrides,
    actions,
    registry: baseRegistry,
  } = buildWorkbenchFixture({
    includeConflict: true,
    includeLegacy: true,
  });

  const dcimId = SkillId.make("sk-dcim");
  const localId = SkillId.make("sk-local-only");
  const dcimDef = baseRegistry.definitions.find((def) => def.id === dcimId)!;
  const localDef = baseRegistry.localOnlySkills[0]!.definition;

  const aggregatedRegistry = deriveMergedSkillsRegistry(
    [
      {
        environmentId: ENV_MAC,
        definitions: [bannerMacDef, dcimDef, localDef],
        installations: [
          makeInstallation(bannerMacId, ENV_MAC, "dig-banner-1", "installed"),
          makeInstallation(dcimId, ENV_MAC, "dig-dcim-2", "version-conflict", [
            "dig-dcim-2",
            "dig-dcim-1",
          ]),
          makeInstallation(localId, ENV_MAC, "dig-local-1", "installed"),
        ],
        releases: [
          makeRelease(bannerMacId, "banner-design", "dig-banner-1"),
          makeRelease(dcimId, "dcim-triage", "dig-dcim-2"),
          makeRelease(localId, "local-secret-helper", "dig-local-1"),
        ],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [bannerLinuxDef, dcimDef],
        installations: [
          makeInstallation(bannerLinuxId, ENV_LINUX, "dig-banner-1", "installed"),
          makeInstallation(dcimId, ENV_LINUX, "dig-dcim-2", "installed"),
        ],
        releases: [
          makeRelease(bannerLinuxId, "banner-design", "dig-banner-1"),
          makeRelease(dcimId, "dcim-triage", "dig-dcim-2"),
        ],
      },
    ],
    { legacyEnvironmentIds: [ENV_LEGACY] },
  );

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={{ ...overrides, registry: aggregatedRegistry }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await expect
    .element(
      screen.getByText("Upgrade server on Legacy Box to enable cross-environment skill sync."),
    )
    .toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Open legacy settings" }))
    .toHaveAttribute("href", "/settings/skills");
  await expect
    .element(screen.getByRole("link", { name: "Skill settings" }))
    .toHaveAttribute("href", "/settings/skills");

  // Same-name banner-design installed on MacBook Pro and GM3Pro merges into ONE aggregated row.
  const bannerRows = screen.container.querySelectorAll('[data-skill-group="group:banner-design"]');
  expect(bannerRows.length).toBe(1);
  expect(bannerRows[0]?.textContent).toContain("MacBook Pro");
  expect(bannerRows[0]?.textContent).toContain("GM3Pro");
  expect((bannerRows[0] as HTMLElement).dataset.skillBadge).toBe("healthy");

  // Selecting dcim-triage shows PR-style detail tabs, rendered SKILL.md, conflict actions, and Settings deep-link.
  const conflictRow = screen.container.querySelector<HTMLElement>(
    '[data-skill-row="shared:sk-dcim"]',
  );
  expect(conflictRow?.dataset.skillBadge).toBe("version-conflict");
  await userEvent.click(conflictRow!);

  await expect.element(page.getByText(/Check rack alarms first\./)).toBeVisible();
  await expect
    .element(page.getByRole("link", { name: "Edit in Settings" }))
    .toHaveAttribute("href", "/settings/skills?machine=env-mac#skill-dcim-triage");

  // Lightweight inline tag editing updates tag scope without leaving the Skills page.
  await userEvent.click(page.getByRole("button", { name: "Edit effective tags" }));
  await userEvent.click(page.getByRole("option", { name: "All tags" }));
  await userEvent.click(page.getByRole("button", { name: "Save tags" }));
  expect(actions.updatePolicyOrScope).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: ENV_MAC,
      input: expect.objectContaining({
        skillId: dcimId,
        scope: expect.objectContaining({ tags: { mode: "all" } }),
      }),
    }),
  );

  // Inline conflict banner in Overview resolves conflicts directly.
  await userEvent.click(page.getByRole("button", { name: "Accept remote" }));
  expect(actions.resolveConflict).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      skillId: dcimId,
      resolution: { mode: "accept-remote" },
    },
  });

  // Files tab shows raw package files and capabilities.
  await userEvent.click(page.getByRole("button", { name: "Files", exact: true }));
  await expect.element(page.getByRole("option", { name: "SKILL.md" })).toBeVisible();
  await expect.element(page.getByText("Manual invocation only")).toBeVisible();

  // Versions tab supports rollback.
  await userEvent.click(page.getByRole("button", { name: "Versions", exact: true }));
  await userEvent.click(page.getByRole("button", { name: "Roll back" }));
  expect(actions.resolveConflict).toHaveBeenCalledWith({
    environmentId: ENV_MAC,
    input: {
      skillId: dcimId,
      resolution: { mode: "rollback", digest: "dig-dcim-1" },
    },
  });

  // Closing the right panel returns the list to full width; clicking a row reopens it.
  await userEvent.click(page.getByRole("button", { name: "Close details" }));
  await expect
    .element(page.getByRole("navigation", { name: "Skill detail tabs" }))
    .not.toBeInTheDocument();
  await userEvent.click(bannerRows[0] as HTMLElement);
  await expect.element(page.getByRole("navigation", { name: "Skill detail tabs" })).toBeVisible();
});

it("B1: Settings Local discovery tab uses non-destructive unmanage for Stop managing, offers Restore original locations and destructive Uninstall", async () => {
  const managedWithBackup: ManagedSkill = {
    id: "managed-sk-1",
    name: "team-lint",
    description: "Team lint workflow",
    sourceId: "community",
    sourceLabel: "Git / HTTP",
    locator: "org/skills",
    requestedSkill: "team-lint",
    policy: "automatic",
    status: "ready",
    activeDigest: "dig-lint-1",
    availableDigest: null,
    failure: null,
    checkedAt: NOW,
    bindings: [],
    versions: [],
    backups: [
      {
        original: "/home/user/.agents/skills/team-lint",
        backup: "/state/skills/backups/managed-sk-1/team-lint",
      },
    ],
  };

  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: false,
    managedSkills: [managedWithBackup],
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <ConfirmDialogHost />
      <SkillsWorkbenchOverridesContext value={overrides}>
        <SyncedEnvironmentSkillsSettings environmentId={ENV_MAC} connected />
      </SkillsWorkbenchOverridesContext>
    </AppAtomRegistryProvider>,
    { router: "/settings/skills" },
  );

  await userEvent.click(screen.getByRole("tab", { name: "Local discovery" }));
  await expect.element(screen.getByText("unmanaged-local-tool")).toBeVisible();
  await expect.element(screen.getByText("team-lint")).toBeVisible();

  // B1: Stop managing submits non-destructive `{ type: "unmanage", restore: false }`, NEVER `remove`.
  await userEvent.click(screen.getByRole("button", { name: "Stop managing" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));
  expect(actions.mutate).toHaveBeenLastCalledWith({
    environmentId: ENV_MAC,
    input: { type: "unmanage", id: "managed-sk-1", restore: false },
  });

  // B1: Restore original locations submits `{ type: "unmanage", restore: true }`.
  await userEvent.click(screen.getByRole("button", { name: "Restore original locations" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));
  expect(actions.mutate).toHaveBeenLastCalledWith({
    environmentId: ENV_MAC,
    input: { type: "unmanage", id: "managed-sk-1", restore: true },
  });

  // B1: Explicit destructive Uninstall submits `{ type: "remove" }`.
  await userEvent.click(screen.getByRole("button", { name: "Uninstall" }));
  await userEvent.click(page.getByRole("button", { name: "Confirm" }));
  expect(actions.mutate).toHaveBeenLastCalledWith({
    environmentId: ENV_MAC,
    input: { type: "remove", id: "managed-sk-1" },
  });
});

it("M2 & m2: validates save-as-copy names and guards file-switch races in SkillsPage, and blocks empty allowlists and invalid CLI exports in Settings", async () => {
  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: true,
    linuxStatus: "not-in-scope",
    propagation: { mode: "selected-environments", environmentIds: [ENV_MAC, ENV_OFFLINE] },
    envScope: { mode: "selected", ids: [ENV_MAC, ENV_OFFLINE] },
  });

  let resolveSlowScript:
    | ((value: ReturnType<typeof AsyncResult.success<ReadPackageFileMockValue>>) => void)
    | null = null;
  type ReadPackageFileMockValue = {
    skillId: SkillId;
    digest: string;
    file: string;
    directory: string;
    text: string;
    truncated: boolean;
    files: string[];
  };
  let scriptAbortSignal: AbortSignal | undefined;
  actions.readPackageFile.mockImplementation(
    async (
      args?: {
        readonly environmentId: EnvironmentId;
        readonly input: {
          readonly skillId: SkillId;
          readonly digest?: string;
          readonly file?: string;
        };
      },
      call?: { readonly signal?: AbortSignal },
    ) => {
      const requested = args?.input.file ?? "SKILL.md";
      if (requested === "scripts/check.py") {
        scriptAbortSignal = call?.signal;
        return new Promise((resolve) => {
          resolveSlowScript = resolve;
        });
      }
      return AsyncResult.success({
        skillId: SkillId.make("sk-dcim"),
        digest: "dig-dcim-2",
        file: requested,
        directory: "/state/skills/versions/sk-dcim/dig-dcim-2",
        text: requested === "SKILL.md" ? "# SKILL_MD_FRESH" : `# ${requested}`,
        truncated: false,
        files: ["SKILL.md", "scripts/check.py"],
      });
    },
  );

  // Part 1: SkillsPage save-as-copy validation and file-switch race guard.
  {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SidebarProvider>
          <SkillsPage overrides={overrides} />
        </SidebarProvider>
      </AppAtomRegistryProvider>,
      { router: "/skills" },
    );

    await userEvent.click(
      screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-dcim"]')!,
    );
    await userEvent.click(page.getByRole("button", { name: "Save as copy" }));

    const nameInput = page.getByRole("textbox", { name: "Local copy name" });
    await expect.element(nameInput).toHaveValue("dcim-triage-local");

    await userEvent.clear(nameInput);
    await userEvent.fill(nameInput, "../bad name");
    await expect
      .element(
        page.getByText(
          'Use 1–128 letters, digits, ".", "_", or "-", starting with a letter or digit.',
        ),
      )
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Create local copy" })).toBeDisabled();

    await userEvent.clear(nameInput);
    await userEvent.fill(nameInput, "dcim-triage-copy");
    await userEvent.click(page.getByRole("button", { name: "Create local copy" }));
    expect(actions.resolveConflict).toHaveBeenCalledWith({
      environmentId: ENV_MAC,
      input: {
        skillId: SkillId.make("sk-dcim"),
        resolution: { mode: "save-as-copy", newName: "dcim-triage-copy" },
      },
    });

    await userEvent.click(page.getByRole("button", { name: "Files", exact: true }));
    await expect.element(page.getByText("# SKILL_MD_FRESH")).toBeVisible();

    await userEvent.click(page.getByRole("option", { name: "scripts/check.py" }));
    expect(resolveSlowScript).not.toBeNull();
    expect(scriptAbortSignal?.aborted).toBe(false);

    await userEvent.click(page.getByRole("option", { name: "SKILL.md" }));
    expect(scriptAbortSignal?.aborted).toBe(true);
    await expect.element(page.getByText("# SKILL_MD_FRESH")).toBeVisible();

    resolveSlowScript!(
      AsyncResult.success({
        skillId: SkillId.make("sk-dcim"),
        digest: "dig-dcim-2",
        file: "scripts/check.py",
        directory: "/state/skills/versions/sk-dcim/dig-dcim-2",
        text: "# STALE_SCRIPT_SHOULD_NOT_WIN",
        truncated: false,
        files: ["SKILL.md", "scripts/check.py"],
      }),
    );
    await expect.element(page.getByText("# SKILL_MD_FRESH")).toBeVisible();
    expect(document.body.textContent).not.toContain("STALE_SCRIPT_SHOULD_NOT_WIN");
  }

  // Part 2: Settings Policies & export tab enforces offline chips, empty allowlist guard, and CLI export blocks.
  {
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SkillsWorkbenchOverridesContext value={overrides}>
          <SyncedEnvironmentSkillsSettings environmentId={ENV_LINUX} connected />
        </SkillsWorkbenchOverridesContext>
      </AppAtomRegistryProvider>,
      { router: "/settings/skills" },
    );

    await userEvent.click(
      screen.container.querySelector<HTMLElement>('[data-settings-skill-row="shared:sk-healthy"]')!,
    );

    const offlinePropagationChip = screen
      .getByRole("button", { name: "Offline Server (offline)" })
      .first();
    await expect.element(offlinePropagationChip).toBeVisible();
    await expect.element(offlinePropagationChip).toHaveAttribute("aria-pressed", "true");

    await userEvent.click(screen.getByRole("button", { name: "MacBook Pro" }).first());
    await userEvent.click(offlinePropagationChip);
    await expect
      .element(
        screen.getByText("Select at least one environment for selected-environments propagation."),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Save scope" })).toBeDisabled();

    // GM3Pro has status not-in-scope -> CLI export disabled with reason.
    await expect
      .element(
        screen.getByText(
          "CLI export is disabled because this skill is not in scope on this environment.",
        ),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("switch", { name: "Export to Shared skills on GM3Pro" }))
      .toBeDisabled();

    // Tag-scoped dcim-triage blocks CLI export.
    await userEvent.click(
      screen.container.querySelector<HTMLElement>('[data-settings-skill-row="shared:sk-dcim"]')!,
    );
    await expect
      .element(
        screen.getByText(
          "CLI export is disabled for tag-scoped skills because external CLIs cannot enforce tag group isolation.",
        ),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("switch", { name: "CLI export disabled on GM3Pro" }))
      .toBeDisabled();
  }
});

it("M3: aggregates write permissions across environments, keeps install target selector visible after load, and prefers writable skill holder for inline tag and policy updates", async () => {
  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: false,
    permissions: {
      canManageByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canUpdatePolicyByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canResolveConflict: true,
      canSetCliExport: true,
      canSetBridgeOptIn: true,
      canReadPackageFile: true,
    },
  });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  // Install button is enabled because GM3Pro has write permission even though MacBook Pro does not.
  const installButton = screen.getByRole("button", { name: "Install" });
  await expect.element(installButton).toBeEnabled();

  // Inline tag quick edit on alpha-healthy routes write to writable GM3Pro, not read-only MacBook Pro.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-healthy"]')!,
  );
  await userEvent.click(page.getByRole("button", { name: "Edit effective tags" }));
  await userEvent.click(page.getByRole("option", { name: "#dcim" }));
  await userEvent.click(page.getByRole("button", { name: "Save tags" }));
  expect(actions.updatePolicyOrScope).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: ENV_LINUX,
      input: expect.objectContaining({
        skillId: SkillId.make("sk-healthy"),
        scope: expect.objectContaining({ tags: { mode: "selected", ids: [TAG_DCIM] } }),
      }),
    }),
  );

  // Close sheet if compact, then open Install modal -> keeps Target environment selector visible after load.
  await userEvent.keyboard("{Escape}");
  await userEvent.click(installButton);
  const envSelect = page.getByRole("combobox", { name: "Target environment" });
  await expect.element(envSelect).toBeVisible();
  await expect.element(envSelect).toHaveTextContent("GM3Pro");

  await userEvent.fill(page.getByRole("textbox", { name: "Skill location" }), "owner/repo");
  await userEvent.click(envSelect);
  await userEvent.click(page.getByRole("option", { name: "MacBook Pro" }));
  await expect
    .element(
      page.getByText(
        "Provider management permission is required to install skills on MacBook Pro.",
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Install" }))
    .toBeDisabled();
});

it("M3 re-review: never routes policy writes or package previews to an environment lacking an active definition or materialized package", async () => {
  const macOnlySkillId = SkillId.make("sk-mac-only-metadata");
  const macOnlyDefinition: SkillDefinition = {
    id: macOnlySkillId,
    createdAt: NOW,
    createdByEnvironmentId: ENV_MAC,
    meta: {
      value: {
        name: "mac-only-skill",
        description: "Only synced on read-only MacBook Pro in metadata-only state",
        source: {
          kind: "skills",
          sourceId: "community",
          locator: "org/mac-only",
          requestedSkill: "",
        },
        policy: "manual",
      },
      clock: makeClock(40),
    },
    desiredRelease: {
      value: {
        digest: "dig-mac-only-1",
        changeKind: "manual",
        updatedByEnvironmentId: ENV_MAC,
      },
      clock: makeClock(40),
    },
    propagation: {
      value: { mode: "selected-environments", environmentIds: [ENV_MAC] },
      clock: makeClock(40),
    },
    scope: {
      value: { environments: { mode: "all" }, tags: { mode: "all" } },
      clock: makeClock(40),
    },
    deleted: { value: null, clock: makeClock(40) },
  };
  const macMetadataOnlyInstallation: SkillInstallation = {
    skillId: macOnlySkillId,
    environmentId: ENV_MAC,
    installedDigest: null,
    actualDigest: null,
    availableUpstreamDigest: null,
    status: "metadata-only",
    failureReason: null,
    failureDetail: null,
    localVersions: [],
    cliExports: [],
    lastSyncedAt: NOW,
  };
  const linuxTombstoneDefinition: SkillDefinition = {
    ...macOnlyDefinition,
    deleted: { value: NOW, clock: makeClock(10, ENV_LINUX) },
  };

  const registry = deriveMergedSkillsRegistry([
    {
      environmentId: ENV_MAC,
      definitions: [macOnlyDefinition],
      installations: [macMetadataOnlyInstallation],
      releases: [],
    },
    {
      environmentId: ENV_LINUX,
      definitions: [linuxTombstoneDefinition],
      installations: [],
      releases: [],
    },
  ]);

  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: false,
    permissions: {
      canManageByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canUpdatePolicyByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canReadPackageFileByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canResolveConflict: true,
      canSetCliExport: true,
      canSetBridgeOptIn: true,
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={{ ...overrides, registry }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-row="shared:sk-mac-only-metadata"]')!,
  );

  // ENV_MAC is read-only and ENV_LINUX only has a tombstone -> inline tag edit is disabled.
  await expect
    .element(page.getByRole("button", { name: "Edit effective tags" }))
    .toHaveAttribute("aria-disabled", "true");
  expect(actions.updatePolicyOrScope).not.toHaveBeenCalled();

  // Files tab shows unmaterialized empty state instead of querying ENV_LINUX.
  await userEvent.click(page.getByRole("button", { name: "Files", exact: true }));
  await expect
    .element(page.getByText("No online environment holds a materialized package for preview."))
    .toBeVisible();
  expect(actions.readPackageFile).not.toHaveBeenCalled();
});

it("m3 & m4: Settings policy editor preserves pending unknown tag chips on save, displays read-only origin for local-only skills, and lets shared skills pick local-only origin environment", async () => {
  const pendingTagId = TagId.make("tag-pending-remote");
  const {
    overrides,
    actions,
    registry: baseRegistry,
  } = buildWorkbenchFixture({
    includeConflict: false,
    propagation: { mode: "selected-environments", environmentIds: [ENV_MAC, ENV_OFFLINE] },
  });

  const skDcimId = SkillId.make("sk-dcim");
  const dcimDefWithPending = makeDefinition({
    id: skDcimId,
    name: "dcim-triage",
    description: "DCIM alarm triage runbook",
    digest: "dig-dcim-2",
    tags: { mode: "selected", ids: [TAG_DCIM, pendingTagId] },
  });
  const healthyDef = baseRegistry.definitions.find(
    (definition) => definition.id === SkillId.make("sk-healthy"),
  )!;
  const localDef = baseRegistry.localOnlySkills[0]!.definition;

  const registry = deriveMergedSkillsRegistry([
    {
      environmentId: ENV_MAC,
      definitions: [healthyDef, dcimDefWithPending, localDef],
      installations: [
        makeInstallation(healthyDef.id, ENV_MAC, "dig-healthy-1", "installed"),
        makeInstallation(skDcimId, ENV_MAC, "dig-dcim-2", "installed"),
        makeInstallation(localDef.id, ENV_MAC, "dig-local-1", "installed"),
      ],
      releases: [
        makeRelease(healthyDef.id, "alpha-healthy", "dig-healthy-1"),
        makeRelease(skDcimId, "dcim-triage", "dig-dcim-2"),
        makeRelease(localDef.id, "local-secret-helper", "dig-local-1"),
      ],
    },
    {
      environmentId: ENV_LINUX,
      definitions: [healthyDef, dcimDefWithPending],
      installations: [
        makeInstallation(healthyDef.id, ENV_LINUX, "dig-healthy-1", "installed"),
        makeInstallation(skDcimId, ENV_LINUX, "dig-dcim-2", "installed"),
      ],
      releases: [
        makeRelease(healthyDef.id, "alpha-healthy", "dig-healthy-1"),
        makeRelease(skDcimId, "dcim-triage", "dig-dcim-2"),
      ],
    },
  ]);

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SkillsWorkbenchOverridesContext value={{ ...overrides, registry }}>
        <SyncedEnvironmentSkillsSettings environmentId={ENV_MAC} connected />
      </SkillsWorkbenchOverridesContext>
    </AppAtomRegistryProvider>,
    { router: "/settings/skills" },
  );

  // m3: dcim-triage renders the unsynced tag chip and preserves it when saving propagation changes.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-settings-skill-row="shared:sk-dcim"]')!,
  );
  const pendingChip = screen.getByRole("button", { name: `#${pendingTagId}` });
  await expect.element(pendingChip).toBeVisible();
  await expect.element(pendingChip).toHaveAttribute("aria-pressed", "true");

  // m4: switching shared dcim-triage to local-only renders origin environment radio chips and revocation hint.
  await userEvent.click(screen.getByRole("button", { name: "Local only" }));
  await expect
    .element(
      screen.getByText(
        "This skill will only remain on the selected environment; copies on other environments will be revoked.",
      ),
    )
    .toBeVisible();
  const macOriginRadio = screen.getByRole("radio", { name: "MacBook Pro" });
  const linuxOriginRadio = screen.getByRole("radio", { name: "GM3Pro" });
  await expect.element(macOriginRadio).toHaveAttribute("aria-checked", "true");
  await userEvent.click(linuxOriginRadio);
  await expect.element(linuxOriginRadio).toHaveAttribute("aria-checked", "true");

  await userEvent.click(screen.getByRole("button", { name: "Save scope" }));
  expect(actions.updatePolicyOrScope).toHaveBeenLastCalledWith(
    expect.objectContaining({
      environmentId: ENV_LINUX,
      input: expect.objectContaining({
        skillId: skDcimId,
        propagation: { mode: "local-only", originEnvironmentId: ENV_LINUX },
        scope: expect.objectContaining({
          tags: { mode: "selected", ids: [TAG_DCIM, pendingTagId] },
        }),
      }),
    }),
  );

  // m4: offline origin environments cannot be selected for local-only.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-settings-skill-row="shared:sk-healthy"]')!,
  );
  await userEvent.click(screen.getByRole("button", { name: "Local only" }));
  const offlineOriginRadio = screen.getByRole("radio", { name: "Offline Server (offline)" });
  await expect.element(offlineOriginRadio).toBeVisible();
  await expect.element(offlineOriginRadio).toBeDisabled();

  // m4: existing local-only skill displays its read-only origin environment instead of radio chips.
  await userEvent.click(
    screen.container.querySelector<HTMLElement>(
      '[data-settings-skill-row="local:env-mac:sk-local-only"]',
    )!,
  );
  await expect.element(screen.getByText("Origin environment: MacBook Pro")).toBeVisible();
  expect(document.querySelector('[role="radiogroup"]')).toBeNull();
});

it("deep-links #skill-... hashes in Settings across same-name definitions and in-page hash changes, and surfaces mutate failures", async () => {
  using toastAdd = vi.spyOn(toastManager, "add");
  const bannerMacId = SkillId.make("sk-banner-a");
  const bannerLinuxId = SkillId.make("sk-banner-z");
  const bannerMacDef = makeDefinition({
    id: bannerMacId,
    name: "banner-design",
    description: "Mac variant",
    digest: "dig-mac",
    environments: { mode: "selected", ids: [ENV_MAC] },
  });
  const bannerLinuxDef = makeDefinition({
    id: bannerLinuxId,
    name: "banner-design",
    description: "Linux variant",
    digest: "dig-linux",
    environments: { mode: "selected", ids: [ENV_LINUX] },
  });
  const dcimId = SkillId.make("sk-dcim");
  const dcimDef = makeDefinition({
    id: dcimId,
    name: "dcim-triage",
    description: "DCIM triage",
    digest: "dig-dcim",
  });

  const registry = deriveMergedSkillsRegistry([
    {
      environmentId: ENV_MAC,
      definitions: [bannerMacDef, dcimDef],
      installations: [
        makeInstallation(bannerMacId, ENV_MAC, "dig-mac", "installed"),
        makeInstallation(dcimId, ENV_MAC, "dig-dcim", "installed"),
      ],
      releases: [],
    },
    {
      environmentId: ENV_LINUX,
      definitions: [bannerLinuxDef, dcimDef],
      installations: [
        makeInstallation(bannerLinuxId, ENV_LINUX, "dig-linux", "installed"),
        makeInstallation(dcimId, ENV_LINUX, "dig-dcim", "installed"),
      ],
      releases: [],
    },
  ]);

  const { overrides, actions } = buildWorkbenchFixture({ includeConflict: false });
  actions.mutate.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("disk full"))));

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SkillsWorkbenchOverridesContext value={{ ...overrides, registry }}>
        <SyncedEnvironmentSkillsSettings environmentId={ENV_LINUX} connected />
      </SkillsWorkbenchOverridesContext>
    </AppAtomRegistryProvider>,
    { router: "/settings/skills?machine=env-linux#skill-Banner-Design" },
  );

  // Uppercase hash prefers the definition hosted on ENV_LINUX (`sk-banner-z`) over alphabetical `sk-banner-a`.
  const linuxBannerRow = screen.container.querySelector<HTMLElement>(
    '[data-settings-skill-row="shared:sk-banner-z"]',
  );
  const macBannerRow = screen.container.querySelector<HTMLElement>(
    '[data-settings-skill-row="shared:sk-banner-a"]',
  );
  await expect.element(linuxBannerRow!).toHaveAttribute("aria-selected", "true");
  expect(linuxBannerRow?.textContent).toContain("GM3Pro");
  expect(macBannerRow?.textContent).toContain("MacBook Pro");

  // Empty search renders an explicit empty state instead of a blank panel.
  const searchInput = screen.getByRole("textbox", { name: "Filter skills for policy settings" });
  await userEvent.fill(searchInput, "zzz-does-not-exist");
  await expect.element(screen.getByText("No matching skills")).toBeVisible();

  // Switch to Local discovery and trigger a failing mutate -> surfaces error toast instead of swallowing failure.
  await userEvent.click(screen.getByRole("tab", { name: "Local discovery" }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title: "Could not update skills",
    }),
  );

  // In-page hash navigation resets tab to Policies & export, clears search, and selects the new target skill.
  await screen.router!.history.push("/settings/skills?machine=env-linux#skill-dcim-triage");
  const dcimRow = screen.container.querySelector<HTMLElement>(
    '[data-settings-skill-row="shared:sk-dcim"]',
  );
  await expect.element(dcimRow!).toHaveAttribute("aria-selected", "true");
  await expect.element(searchInput).toHaveValue("");
});

it("handles mixed tag scopes, LWW-safe tag saves, null-detail RPC failures, skipped read-only variants, and readable preview fallback across aggregated variants", async () => {
  await using _viewport = await useDesktopViewport();
  using toastAdd = vi.spyOn(toastManager, "add");

  const varMacId = SkillId.make("sk-mixed-mac");
  const varLinuxId = SkillId.make("sk-mixed-linux");
  const varMacDef = makeDefinition({
    id: varMacId,
    name: "mixed-skill",
    description: "Mac copy with all tags",
    digest: "dig-mac-1",
    tags: { mode: "all" },
    environments: { mode: "selected", ids: [ENV_MAC] },
  });
  const varLinuxDef = makeDefinition({
    id: varLinuxId,
    name: "mixed-skill",
    description: "Linux copy with empty selected tags",
    digest: "dig-linux-1",
    tags: { mode: "selected", ids: [] },
    environments: { mode: "selected", ids: [ENV_LINUX] },
  });

  const registry = deriveMergedSkillsRegistry([
    {
      environmentId: ENV_MAC,
      definitions: [varMacDef],
      installations: [makeInstallation(varMacId, ENV_MAC, "dig-mac-1", "installed")],
      releases: [],
    },
    {
      environmentId: ENV_LINUX,
      definitions: [varLinuxDef],
      installations: [makeInstallation(varLinuxId, ENV_LINUX, "dig-linux-1", "installed")],
      releases: [],
    },
  ]);

  const { overrides, actions } = buildWorkbenchFixture({
    includeConflict: false,
    permissions: {
      canManage: true,
      canUpdatePolicyByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canReadPackageFileByEnvironment: new Map([
        [ENV_MAC, false],
        [ENV_LINUX, true],
      ]),
      canResolveConflict: true,
      canSetCliExport: true,
      canSetBridgeOptIn: true,
    },
  });

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={{ ...overrides, registry }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  await userEvent.click(
    screen.container.querySelector<HTMLElement>('[data-skill-group="group:mixed-skill"]')!,
  );

  // Mixed (all + selected:[]) must show "Mixed across definitions", NOT "No tags (inactive)".
  await expect.element(page.getByText("Mixed across definitions")).toBeVisible();
  expect(document.body.textContent).not.toContain("No tags (inactive)");

  // Files preview skips unreadable ENV_MAC and reads from readable ENV_LINUX.
  expect(actions.readPackageFile).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: ENV_LINUX,
      input: expect.objectContaining({ skillId: varLinuxId }),
    }),
    expect.anything(),
  );

  // Null-detail Failure must NOT show success toast or close the picker.
  actions.updatePolicyOrScope.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(null)));
  await userEvent.click(page.getByRole("button", { name: "Edit effective tags" }));
  await expect
    .element(
      page.getByText("1 definition on a read-only or offline environment will not be updated."),
    )
    .toBeVisible();
  await userEvent.click(page.getByRole("option", { name: "All tags" }));
  await userEvent.click(page.getByRole("button", { name: "Save tags" }));
  expect(toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title: "Could not update tags",
    }),
  );
  // Save payload omits propagation and policy so unrelated LWW clocks are not bumped.
  const firstCallInput = (
    actions.updatePolicyOrScope.mock.calls[0] as unknown as ReadonlyArray<{
      readonly input: Record<string, unknown>;
    }>
  )[0]!.input;
  expect(firstCallInput.propagation).toBeUndefined();
  expect(firstCallInput.policy).toBeUndefined();

  // Retry succeeds and warns about the skipped read-only variant instead of silent full success.
  toastAdd.mockClear();
  actions.updatePolicyOrScope.mockResolvedValueOnce(AsyncResult.success({}));
  await userEvent.click(page.getByRole("button", { name: "Save tags" }));
  expect(toastAdd).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "warning",
      title: "Tags updated for writable definitions",
    }),
  );
});

it("applies the global rail environment filter to visible skills and restores them on reset", async () => {
  using stack = new DisposableStack();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, uiLanguage: "en" });
  const previousUiState = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(previousUiState, true));
  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [ENV_MAC] });

  const { overrides } = buildWorkbenchFixture({ includeConflict: false });
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <SkillsPage overrides={overrides} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: "/skills" },
  );

  // MacBook-only local skill is hidden while ENV_MAC is excluded by the global environment filter.
  expect(
    screen.container.querySelector('[data-skill-row="local:env-mac:sk-local-only"]'),
  ).toBeNull();
  expect(screen.container.querySelector('[data-skill-row="shared:sk-healthy"]')).not.toBeNull();

  // Excluding every environment shows the filtered empty state, and Clear filters restores all.
  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [ENV_MAC, ENV_LINUX] });
  await expect.element(screen.getByRole("button", { name: "Clear filters" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(useUiStateStore.getState().sidebarExcludedEnvironmentIds).toEqual([]);
  await expect
    .element(
      screen.container.querySelector<HTMLElement>(
        '[data-skill-row="local:env-mac:sk-local-only"]',
      )!,
    )
    .toBeVisible();
});

it("stretches the Settings policy listbox to match the detail panel height on desktop and distinguishes replicated same-name definitions by scoped environment", async () => {
  await using _viewport = await useDesktopViewport();

  const defs: Array<SkillDefinition> = [];
  const macInsts: Array<SkillInstallation> = [];
  const linuxInsts: Array<SkillInstallation> = [];

  for (const [index, name] of [
    "banner-design",
    "brainstorming",
    "brand",
    "design",
    "design-system",
    "doc-coauthoring",
  ].entries()) {
    const macId = SkillId.make(`00000000-0000-4000-8000-0000000000a${index}`);
    const linuxId = SkillId.make(`ffffffff-ffff-4fff-8fff-fffffffffff${index}`);
    defs.push(
      makeDefinition({
        id: macId,
        name,
        description: `${name} on MacBook Pro`,
        digest: `dig-${index}`,
        environments: { mode: "selected", ids: [ENV_MAC] },
      }),
      makeDefinition({
        id: linuxId,
        name,
        description: `${name} on GM3Pro`,
        digest: `dig-${index}`,
        environments: { mode: "selected", ids: [ENV_LINUX] },
      }),
    );
    macInsts.push(
      makeInstallation(macId, ENV_MAC, `dig-${index}`, "installed"),
      makeInstallation(linuxId, ENV_MAC, null, "not-in-scope"),
    );
    linuxInsts.push(
      makeInstallation(macId, ENV_LINUX, null, "not-in-scope"),
      makeInstallation(linuxId, ENV_LINUX, `dig-${index}`, "installed"),
    );
  }

  const registry = deriveMergedSkillsRegistry([
    { environmentId: ENV_MAC, definitions: defs, installations: macInsts, releases: [] },
    { environmentId: ENV_LINUX, definitions: defs, installations: linuxInsts, releases: [] },
  ]);

  const { overrides } = buildWorkbenchFixture({ includeConflict: false });
  const richSnapshot: SkillSnapshot = {
    ...overrides.legacySnapshots!.get(ENV_LINUX)!,
    targets: [
      {
        id: "claude-api",
        label: "Claude · API",
        directory: "/users/dev/.claude-api/skills",
        enabled: true,
      },
      {
        id: "codex-api",
        label: "Codex · API",
        directory: "/users/dev/.codex-api/skills",
        enabled: true,
      },
      {
        id: "claude-team",
        label: "Claude · Team",
        directory: "/users/dev/.claude-team/skills",
        enabled: true,
      },
      {
        id: "codex-team",
        label: "Codex · Team",
        directory: "/users/dev/.codex-team/skills",
        enabled: true,
      },
      {
        id: "antigravity",
        label: "Antigravity",
        directory: "/users/dev/.gemini/skills",
        enabled: true,
      },
      {
        id: "directory:shared",
        label: "Shared skills",
        directory: "/users/dev/.agents/skills",
        enabled: true,
      },
    ],
  };

  await using screen = await render(
    <AppAtomRegistryProvider>
      <SkillsWorkbenchOverridesContext
        value={{
          ...overrides,
          registry,
          legacySnapshots: new Map([
            [ENV_MAC, richSnapshot],
            [ENV_LINUX, richSnapshot],
          ]),
        }}
      >
        <SyncedEnvironmentSkillsSettings environmentId={ENV_LINUX} connected />
      </SkillsWorkbenchOverridesContext>
    </AppAtomRegistryProvider>,
    { router: "/settings/skills?machine=env-linux" },
  );

  // On GM3Pro, the active GM3Pro banner-design definition sorts first and shows only GM3Pro,
  // while the replicated MacBook Pro definition shows only MacBook Pro (not both gossip peers).
  const linuxBannerRow = screen.container.querySelector<HTMLElement>(
    '[data-settings-skill-row="shared:ffffffff-ffff-4fff-8fff-fffffffffff0"]',
  )!;
  const macBannerRow = screen.container.querySelector<HTMLElement>(
    '[data-settings-skill-row="shared:00000000-0000-4000-8000-0000000000a0"]',
  )!;
  await expect.element(linuxBannerRow).toHaveAttribute("aria-selected", "true");
  expect(linuxBannerRow.textContent).toContain("GM3Pro");
  expect(linuxBannerRow.textContent).not.toContain("MacBook Pro");
  expect(macBannerRow.textContent).toContain("MacBook Pro");
  expect(macBannerRow.textContent).not.toContain("GM3Pro");

  // Desktop listbox stretches beyond the old max-h-96 (384px) cap and its frame aligns with the right card.
  const listbox = screen.container.querySelector<HTMLElement>(
    '[role="listbox"][aria-label="Skills policy list"]',
  )!;
  const listboxFrame = listbox.parentElement as HTMLElement;
  const detailCard = screen.container.querySelector<HTMLElement>("[data-settings-skill-detail]")!;
  const listboxRect = listbox.getBoundingClientRect();
  const listboxFrameRect = listboxFrame.getBoundingClientRect();
  const detailRect = detailCard.getBoundingClientRect();
  expect(listboxRect.height).toBeGreaterThan(450);
  expect(Math.abs(listboxFrameRect.bottom - detailRect.bottom)).toBeLessThanOrEqual(4);
});
