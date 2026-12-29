import { deriveMergedSkillsRegistry } from "@t3tools/client-runtime/state/skills";
import { deriveMergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  EnvironmentId,
  IsoDateTime,
  SkillId,
  TagId,
  type SkillDefinition,
  type SkillInstallation,
  type SkillSyncedState,
  type TagEntity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSkillSettingsHash,
  buildWorkbenchSkillItems,
  filterWorkbenchSkillGroups,
  groupWorkbenchSkillItems,
  parseSkillSettingsHash,
  pickPreferredSkillEnvironmentId,
} from "./skillsWorkbench.logic";

const ENV_MAC = EnvironmentId.make("env-mac");
const ENV_LINUX = EnvironmentId.make("env-linux");
const ENV_OFFLINE = EnvironmentId.make("env-offline");
const TAG_DCIM = TagId.make("tag-dcim");
const TAG_WEB = TagId.make("tag-web");
const NOW = IsoDateTime.make("2026-12-20T00:00:00.000Z");

function makeClock(physicalMs: number, environmentId = ENV_MAC) {
  return { physicalMs, logical: 0, environmentId };
}

function makeDefinition(input: {
  readonly id: SkillId;
  readonly name: string;
  readonly digest?: string;
  readonly sourceId?: string;
  readonly policy?: SkillDefinition["meta"]["value"]["policy"];
  readonly propagation?: SkillDefinition["propagation"]["value"];
  readonly environments?: SkillDefinition["scope"]["value"]["environments"];
  readonly tags?: SkillDefinition["scope"]["value"]["tags"];
  readonly physicalMs?: number;
}): SkillDefinition {
  const clock = makeClock(input.physicalMs ?? 1_000);
  return {
    id: input.id,
    createdAt: NOW,
    createdByEnvironmentId: ENV_MAC,
    meta: {
      clock,
      value: {
        name: input.name,
        description: `${input.name} description`,
        source: {
          kind: "skills",
          sourceId: input.sourceId ?? "community",
          locator: "org/skills",
          requestedSkill: input.name,
        },
        policy: input.policy ?? "automatic",
      },
    },
    desiredRelease: {
      clock,
      value: {
        digest: input.digest ?? "dig-1",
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
  status: SkillInstallation["status"],
  installedDigest: string | null = "dig-1",
): SkillInstallation {
  return {
    skillId,
    environmentId,
    installedDigest,
    actualDigest: installedDigest,
    availableUpstreamDigest: null,
    status,
    failureReason: null,
    failureDetail: null,
    localVersions: installedDigest ? [installedDigest] : [],
    cliExports: [],
    lastSyncedAt: NOW,
  };
}

function makeTagRegistry() {
  const tags: ReadonlyArray<TagEntity> = [
    {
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
    },
    {
      id: TAG_WEB,
      name: "web",
      normalizedName: "web",
      color: "green",
      sortOrder: 1,
      pinnedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
      updatedByEnvironmentId: ENV_MAC,
      deletedAt: null,
      mergedIntoTagId: null,
    },
  ];
  return deriveMergedTagRegistry([{ tags, repositoryTags: [] }]);
}

function buildGroups(
  states: ReadonlyArray<SkillSyncedState>,
  connectedEnvironmentIds: ReadonlyArray<EnvironmentId> = [ENV_MAC, ENV_LINUX],
) {
  const registry = deriveMergedSkillsRegistry(states);
  const tagRegistry = makeTagRegistry();
  const items = buildWorkbenchSkillItems(registry);
  const groups = groupWorkbenchSkillItems(items, { connectedEnvironmentIds, tagRegistry });
  return { items, groups, tagRegistry };
}

describe("skillsWorkbench.logic", () => {
  it("normalizes uppercase and encoded skill settings hashes", () => {
    expect(buildSkillSettingsHash("My Skill")).toBe("skill-my%20skill");
    expect(parseSkillSettingsHash("#skill-MySkill")).toBe("myskill");
    expect(parseSkillSettingsHash("skill-My%20Skill")).toBe("my skill");
    expect(parseSkillSettingsHash("#other-anchor")).toBeNull();
    expect(parseSkillSettingsHash("#skill-%E0%A4%A")).toBeNull();
  });

  it("preserves same-environment duplicate definitions without overwriting environmentEntries", () => {
    const sharedId = SkillId.make("sk-shared");
    const localId = SkillId.make("sk-local");
    const sharedDef = makeDefinition({
      id: sharedId,
      name: "banner-design",
      digest: "dig-shared",
      sourceId: "community",
    });
    const localDef = makeDefinition({
      id: localId,
      name: "banner-design",
      digest: "dig-local",
      sourceId: "local",
      propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
    });

    const { groups } = buildGroups([
      {
        environmentId: ENV_MAC,
        definitions: [sharedDef, localDef],
        installations: [
          makeInstallation(sharedId, ENV_MAC, "installed", "dig-shared"),
          makeInstallation(localId, ENV_MAC, "version-conflict", "dig-local"),
        ],
        releases: [],
      },
    ]);

    expect(groups).toHaveLength(1);
    const group = groups[0]!;
    const macEntries = group.environmentEntries.filter((entry) => entry.environmentId === ENV_MAC);
    expect(macEntries).toHaveLength(2);
    expect(macEntries.map((entry) => entry.item.skillId).sort()).toEqual([localId, sharedId]);
    expect(group.syncedEnvironmentCount).toBe(1);
    expect(group.propagationSummary).toBe("mixed");
    expect(group.hasLocalOnlyVariant).toBe(true);
    expect(group.hasSharedVariant).toBe(true);
  });

  it("distinguishes mixed tag scopes (including all + selected:[]) from unanimous selected:[]", () => {
    const idA = SkillId.make("sk-a");
    const idB = SkillId.make("sk-b");
    const defAll = makeDefinition({
      id: idA,
      name: "mixed-empty",
      tags: { mode: "all" },
      environments: { mode: "selected", ids: [ENV_MAC] },
    });
    const defSelectedEmpty = makeDefinition({
      id: idB,
      name: "mixed-empty",
      tags: { mode: "selected", ids: [] },
      environments: { mode: "selected", ids: [ENV_LINUX] },
    });

    const { groups } = buildGroups([
      {
        environmentId: ENV_MAC,
        definitions: [defAll],
        installations: [makeInstallation(idA, ENV_MAC, "installed")],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [defSelectedEmpty],
        installations: [makeInstallation(idB, ENV_LINUX, "installed")],
        releases: [],
      },
    ]);

    const group = groups[0]!;
    expect(group.hasMixedTagScopes).toBe(true);
    expect(group.tagScopeSummary).toBe("mixed");
    expect(group.isAllTags).toBe(false);
    expect(group.canonicalTagIds).toEqual([]);
  });

  it("respects selected-environments propagation during aggregation and environment filtering", () => {
    const macOnlySharedId = SkillId.make("sk-mac-prop");
    const def = makeDefinition({
      id: macOnlySharedId,
      name: "mac-prop-skill",
      propagation: { mode: "selected-environments", environmentIds: [ENV_MAC] },
      environments: { mode: "all" },
    });

    const { groups, tagRegistry } = buildGroups([
      {
        environmentId: ENV_MAC,
        definitions: [def],
        installations: [makeInstallation(macOnlySharedId, ENV_MAC, "installed")],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [],
        installations: [],
        releases: [],
      },
    ]);

    expect(groups[0]!.environmentEntries.map((entry) => entry.environmentId)).toEqual([ENV_MAC]);

    const envLabels = new Map([
      [ENV_MAC, "MacBook Pro"],
      [ENV_LINUX, "GM3Pro"],
    ]);
    const linuxFiltered = filterWorkbenchSkillGroups(
      groups,
      { search: "", environmentId: ENV_LINUX, tagId: null, onlyAttention: false },
      { environmentLabels: envLabels, tagRegistry },
    );
    expect(linuxFiltered).toHaveLength(0);
  });

  it("keeps failing uninstalled environments in displayEnvironmentIds and matches mixed groups under both local and synced scope filters", () => {
    const sharedId = SkillId.make("sk-shared-fail");
    const localId = SkillId.make("sk-local-pair");
    const sharedDef = makeDefinition({
      id: sharedId,
      name: "pair-skill",
      propagation: { mode: "selected-environments", environmentIds: [ENV_MAC, ENV_LINUX] },
    });
    const localDef = makeDefinition({
      id: localId,
      name: "pair-skill",
      propagation: { mode: "local-only", originEnvironmentId: ENV_MAC },
    });

    const { groups, tagRegistry } = buildGroups([
      {
        environmentId: ENV_MAC,
        definitions: [sharedDef, localDef],
        installations: [
          makeInstallation(sharedId, ENV_MAC, "installed", "dig-1"),
          makeInstallation(localId, ENV_MAC, "not-in-scope", "dig-1"),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [sharedDef],
        installations: [makeInstallation(sharedId, ENV_LINUX, "failed", null)],
        releases: [],
      },
    ]);

    const group = groups[0]!;
    expect(group.status.badge).toBe("failed");
    expect(group.displayEnvironmentIds).toEqual([ENV_MAC, ENV_LINUX]);

    const envLabels = new Map([
      [ENV_MAC, "MacBook Pro"],
      [ENV_LINUX, "GM3Pro"],
    ]);
    expect(
      filterWorkbenchSkillGroups(
        groups,
        { search: "", environmentId: null, tagId: null, onlyAttention: false, scopeKind: "local" },
        { environmentLabels: envLabels, tagRegistry },
      ),
    ).toHaveLength(1);
    expect(
      filterWorkbenchSkillGroups(
        groups,
        { search: "", environmentId: null, tagId: null, onlyAttention: false, scopeKind: "synced" },
        { environmentLabels: envLabels, tagRegistry },
      ),
    ).toHaveLength(1);
  });

  it("requires connected origin environment for local-only items in pickPreferredSkillEnvironmentId", () => {
    const localId = SkillId.make("sk-local-offline");
    const localDef = makeDefinition({
      id: localId,
      name: "offline-local",
      propagation: { mode: "local-only", originEnvironmentId: ENV_OFFLINE },
    });

    const { items } = buildGroups(
      [
        {
          environmentId: ENV_OFFLINE,
          definitions: [localDef],
          installations: [makeInstallation(localId, ENV_OFFLINE, "installed", "dig-1")],
          releases: [],
        },
      ],
      [ENV_MAC],
    );

    expect(pickPreferredSkillEnvironmentId(items[0]!, [ENV_MAC])).toBeNull();
    expect(pickPreferredSkillEnvironmentId(items[0]!, [ENV_MAC, ENV_OFFLINE])).toBe(ENV_OFFLINE);
  });
});
