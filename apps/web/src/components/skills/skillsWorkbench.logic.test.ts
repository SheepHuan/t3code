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
  buildPolicySkillDiscriminators,
  buildSkillSettingsHash,
  buildWorkbenchSkillItems,
  filterWorkbenchSkillGroups,
  groupWorkbenchSkillItems,
  parseSkillSettingsHash,
  pickPreferredSkillEnvironmentId,
  sortPolicySkillItemsForEnvironment,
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

  it("distinguishes duplicate same-name trusted-all definitions by scoped environment and disambiguates identical-env collisions", () => {
    const bannerAId = SkillId.make("3aa93462-29a4-49af-8c0d-ceaf7dbd723a");
    const bannerZId = SkillId.make("ad7b6e32-f1b8-4a8a-949d-7ba8fa99f17f");
    const dupAll1Id = SkillId.make("11111111-1111-4111-8111-111111111111");
    const dupAll2Id = SkillId.make("22222222-2222-4222-8222-222222222222");

    const bannerMacDef = makeDefinition({
      id: bannerAId,
      name: "banner-design",
      digest: "8d4ba904",
      environments: { mode: "selected", ids: [ENV_MAC] },
    });
    const bannerLinuxDef = makeDefinition({
      id: bannerZId,
      name: "banner-design",
      digest: "8d4ba904",
      environments: { mode: "selected", ids: [ENV_LINUX] },
    });
    const dupAll1 = makeDefinition({
      id: dupAll1Id,
      name: "shared-dup",
      digest: "aaaaaaaa",
      environments: { mode: "all" },
    });
    const dupAll2 = makeDefinition({
      id: dupAll2Id,
      name: "shared-dup",
      digest: "bbbbbbbb",
      environments: { mode: "all" },
    });

    const { items } = buildGroups([
      {
        environmentId: ENV_MAC,
        definitions: [bannerMacDef, bannerLinuxDef, dupAll1, dupAll2],
        installations: [
          makeInstallation(bannerAId, ENV_MAC, "installed", "8d4ba904"),
          makeInstallation(bannerZId, ENV_MAC, "not-in-scope", null),
          makeInstallation(dupAll1Id, ENV_MAC, "installed", "aaaaaaaa"),
          makeInstallation(dupAll2Id, ENV_MAC, "installed", "bbbbbbbb"),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [bannerMacDef, bannerLinuxDef, dupAll1, dupAll2],
        installations: [
          makeInstallation(bannerAId, ENV_LINUX, "not-in-scope", null),
          makeInstallation(bannerZId, ENV_LINUX, "installed", "8d4ba904"),
          makeInstallation(dupAll1Id, ENV_LINUX, "installed", "aaaaaaaa"),
          makeInstallation(dupAll2Id, ENV_LINUX, "installed", "bbbbbbbb"),
        ],
        releases: [],
      },
    ]);

    const sortedForLinux = sortPolicySkillItemsForEnvironment(items, ENV_LINUX);
    expect(
      sortedForLinux
        .filter((item) => item.definition.meta.value.name === "banner-design")
        .map((item) => item.skillId),
    ).toEqual([bannerZId, bannerAId]);

    const discriminators = buildPolicySkillDiscriminators(
      sortedForLinux,
      new Map([
        [ENV_MAC, "GM5pro"],
        [ENV_LINUX, "GM3Pro"],
      ]),
    );
    expect(discriminators.get(`shared:${bannerZId}`)).toEqual({
      environmentLabel: "GM3Pro",
      detailLabel: null,
    });
    expect(discriminators.get(`shared:${bannerAId}`)).toEqual({
      environmentLabel: "GM5pro",
      detailLabel: null,
    });
    expect(discriminators.get(`shared:${dupAll1Id}`)).toEqual({
      environmentLabel: "GM3Pro, GM5pro",
      detailLabel: "aaaaaaaa",
    });
    expect(discriminators.get(`shared:${dupAll2Id}`)).toEqual({
      environmentLabel: "GM3Pro, GM5pro",
      detailLabel: "bbbbbbbb",
    });

    // Retained installedDigest on a not-in-scope installation must not outrank an active in-scope
    // definition that has not materialized yet, and selected scope must intersect propagation
    // without falling back to gossip peers when empty.
    const staleOutOfScopeId = SkillId.make("00000000-0000-4000-8000-000000000001");
    const activePendingId = SkillId.make("ffffffff-ffff-4fff-8fff-ffffffffffff");
    const emptySelectedScopeId = SkillId.make("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    const staleOutOfScopeDef = makeDefinition({
      id: staleOutOfScopeId,
      name: "edge-dup",
      digest: "11111111",
      propagation: { mode: "selected-environments", environmentIds: [ENV_MAC] },
      environments: { mode: "selected", ids: [ENV_MAC, ENV_LINUX] },
    });
    const activePendingDef = makeDefinition({
      id: activePendingId,
      name: "edge-dup",
      digest: "22222222",
      environments: { mode: "selected", ids: [ENV_LINUX] },
    });
    const emptySelectedScopeDef = makeDefinition({
      id: emptySelectedScopeId,
      name: "edge-dup",
      digest: "33333333",
      environments: { mode: "selected", ids: [] },
    });

    const { items: edgeItems } = buildGroups([
      {
        environmentId: ENV_MAC,
        definitions: [staleOutOfScopeDef, activePendingDef, emptySelectedScopeDef],
        installations: [
          makeInstallation(staleOutOfScopeId, ENV_MAC, "installed", "11111111"),
          makeInstallation(activePendingId, ENV_MAC, "not-in-scope", null),
          makeInstallation(emptySelectedScopeId, ENV_MAC, "not-in-scope", null),
        ],
        releases: [],
      },
      {
        environmentId: ENV_LINUX,
        definitions: [staleOutOfScopeDef, activePendingDef, emptySelectedScopeDef],
        installations: [
          makeInstallation(staleOutOfScopeId, ENV_LINUX, "not-in-scope", "11111111"),
          makeInstallation(activePendingId, ENV_LINUX, "waiting-transfer", null),
          makeInstallation(emptySelectedScopeId, ENV_LINUX, "not-in-scope", null),
        ],
        releases: [],
      },
    ]);

    const sortedEdgeForLinux = sortPolicySkillItemsForEnvironment(edgeItems, ENV_LINUX);
    expect(sortedEdgeForLinux.map((item) => item.skillId)[0]).toBe(activePendingId);

    const edgeDiscriminators = buildPolicySkillDiscriminators(
      sortedEdgeForLinux,
      new Map([
        [ENV_MAC, "GM5pro"],
        [ENV_LINUX, "GM3Pro"],
      ]),
    );
    expect(edgeDiscriminators.get(`shared:${staleOutOfScopeId}`)).toEqual({
      environmentLabel: "GM5pro",
      detailLabel: null,
    });
    expect(edgeDiscriminators.get(`shared:${activePendingId}`)).toEqual({
      environmentLabel: "GM3Pro",
      detailLabel: null,
    });
    expect(edgeDiscriminators.get(`shared:${emptySelectedScopeId}`)).toEqual({
      environmentLabel: null,
      detailLabel: "org/skills",
    });
  });
});
