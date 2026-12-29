import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  OrchestratorMcpFailure,
  type PeerLink,
  PeerLinkError,
  type PeerModelCatalogEntry,
  peerProviderPolicyKey,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import {
  type LocalModelCandidate,
  matchCatalogModel,
  resolveProviderQuotaStatus,
  resolveProviderUnavailableFallback,
  sanitizeProviderUnavailableReasons,
  selectCrossEnvironmentModelCandidate,
  VirtualModelFallbackCooldownStore,
} from "./CrossEnvironmentModelSelection.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerModelCatalogService from "./PeerModelCatalogService.ts";
import {
  prepareRemoteWorkspaceContext,
  truncateDiffByBoundary,
} from "./RemoteWorkspaceContextGuard.ts";

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver?: string;
  readonly modelSlug: string;
  readonly modelName?: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(input.instanceId),
  driver: ProviderDriverKind.make(input.driver ?? "codex"),
  enabled: input.enabled ?? true,
  installed: input.installed ?? true,
  version: "1.0.0",
  status: input.status ?? "ready",
  auth: { status: input.authStatus ?? "authenticated" },
  checkedAt: "2026-12-29T00:00:00.000Z",
  models: [
    {
      slug: input.modelSlug,
      name: input.modelName ?? input.modelSlug,
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["full-access"],
});

const makeLocalCandidate = (input: {
  readonly instanceId: string;
  readonly driver?: string;
  readonly modelSlug: string;
  readonly modelName?: string;
  readonly executable?: boolean;
  readonly enabledForProject?: boolean;
  readonly quotaStatus?: "available" | "unknown" | "exhausted";
  readonly unavailableReasons?: LocalModelCandidate["unavailableReasons"];
}): LocalModelCandidate => {
  const provider = makeProvider({
    instanceId: input.instanceId,
    ...(input.driver === undefined ? {} : { driver: input.driver }),
    modelSlug: input.modelSlug,
    ...(input.modelName === undefined ? {} : { modelName: input.modelName }),
    enabled: input.enabledForProject ?? true,
  });
  return {
    provider,
    models: [
      {
        slug: input.modelSlug,
        name: input.modelName ?? input.modelSlug,
        quotaStatus: input.quotaStatus ?? "unknown",
      },
    ],
    enabledForProject: input.enabledForProject ?? true,
    orchestrationCapable: true,
    executable: input.executable ?? true,
    quotaStatus: input.quotaStatus ?? "unknown",
    unavailableReasons: input.unavailableReasons ?? [],
  };
};

const makePeer = (input: {
  readonly environmentId: string;
  readonly label: string;
  readonly status?: PeerModelCatalogEntry["status"];
  readonly access?: PeerModelCatalogEntry["access"];
  readonly providerInstanceId?: string;
  readonly driverKind?: string;
  readonly modelSlug: string;
  readonly modelName?: string;
  readonly canRunChildTask?: boolean;
  readonly quotaStatus?: "available" | "unknown" | "exhausted";
  readonly unavailableReasons?: PeerModelCatalogEntry["providers"][number]["unavailableReasons"];
}): PeerModelCatalogEntry => ({
  environmentId: EnvironmentId.make(input.environmentId),
  label: input.label,
  status: input.status ?? "reachable",
  access: input.access ?? "full-access",
  fetchedAt: "2026-12-29T00:00:00.000Z",
  partial: false,
  providers: [
    {
      providerInstanceId: ProviderInstanceId.make(input.providerInstanceId ?? "codex_byok"),
      driverKind: ProviderDriverKind.make(input.driverKind ?? "codex"),
      displayName: "Codex BYOK",
      canRunChildTask: input.canRunChildTask ?? true,
      quotaStatus: input.quotaStatus ?? "unknown",
      unavailableReasons: input.unavailableReasons ?? [],
      models: [
        {
          slug: input.modelSlug,
          name: input.modelName ?? input.modelSlug,
          quotaStatus: input.quotaStatus ?? "unknown",
        },
      ],
    },
  ],
});

describe("matchCatalogModel", () => {
  it("preserves repeated and ordered version digits while keeping token-subset alias matching", () => {
    const models = [
      { slug: "gpt-5.6", name: "gpt-5.6", quotaStatus: "unknown" as const },
      { slug: "gpt-5.4", name: "GPT-5.4", quotaStatus: "unknown" as const },
      { slug: "claude-opus-4-6", name: "Claude Opus 4.6", quotaStatus: "unknown" as const },
    ];
    expect(matchCatalogModel(models, "gpt-5.5")).toBeUndefined();
    expect(matchCatalogModel(models, "gpt-4.5")).toBeUndefined();
    expect(matchCatalogModel(models, "opus 4.6")?.model.slug).toBe("claude-opus-4-6");
    expect(matchCatalogModel(models, "gpt-5.6")?.rank).toBe(0);
  });
});

describe("selectCrossEnvironmentModelCandidate", () => {
  it("always prefers an executable local candidate over any linked peer", () => {
    const envPeer = EnvironmentId.make("env-peer");
    const result = selectCrossEnvironmentModelCandidate({
      requestedModel: "gpt-6.3-astra",
      localCandidates: [
        makeLocalCandidate({
          instanceId: "codex",
          modelSlug: "gpt-6.3-astra",
          quotaStatus: "unknown",
        }),
      ],
      peerCatalogs: [
        makePeer({
          environmentId: "env-peer",
          label: "GM3Pro",
          modelSlug: "gpt-6.3-astra",
          quotaStatus: "available",
        }),
      ],
      peerModelRoutingPriority: [envPeer],
      matchingRepoEnvironmentIds: new Set([envPeer]),
    });
    expect(result).toMatchObject({
      kind: "local",
      providerInstanceId: ProviderInstanceId.make("codex"),
      model: "gpt-6.3-astra",
    });
  });

  it("ranks reachable peers by repo match, routing priority, quota status, and stable label", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const envC = EnvironmentId.make("env-c");
    const peers = [
      makePeer({
        environmentId: "env-a",
        label: "Alpha",
        modelSlug: "gpt-6.3-astra",
        quotaStatus: "unknown",
      }),
      makePeer({
        environmentId: "env-b",
        label: "Beta",
        modelSlug: "gpt-6.3-astra",
        quotaStatus: "available",
      }),
      makePeer({
        environmentId: "env-c",
        label: "Gamma",
        modelSlug: "gpt-6.3-astra",
        quotaStatus: "available",
      }),
    ];

    // Priority puts envC ahead of envB when no repo matches.
    const byPriority = selectCrossEnvironmentModelCandidate({
      requestedModel: "gpt-6.3-astra",
      localCandidates: [],
      peerCatalogs: peers,
      peerModelRoutingPriority: [envC, envB, envA],
    });
    expect(byPriority).toMatchObject({ kind: "remote", environmentId: envC });

    // Matching repo wins over routing priority.
    const byRepo = selectCrossEnvironmentModelCandidate({
      requestedModel: "gpt-6.3-astra",
      localCandidates: [],
      peerCatalogs: peers,
      peerModelRoutingPriority: [envC, envB, envA],
      matchingRepoEnvironmentIds: new Set([envA]),
    });
    expect(byRepo).toMatchObject({ kind: "remote", environmentId: envA });

    // Without priority or repo match, available quota beats unknown quota.
    const byQuota = selectCrossEnvironmentModelCandidate({
      requestedModel: "gpt-6.3-astra",
      localCandidates: [],
      peerCatalogs: [peers[0]!, peers[1]!],
      peerModelRoutingPriority: [],
    });
    expect(byQuota).toMatchObject({ kind: "remote", environmentId: envB });
  });

  it("skips exhausted local and peer instances while allowing unknown quota and reporting unavailable cleanly", () => {
    const result = selectCrossEnvironmentModelCandidate({
      requestedModel: "gpt-6.3-astra",
      localCandidates: [
        makeLocalCandidate({
          instanceId: "codex",
          modelSlug: "gpt-6.3-astra",
          quotaStatus: "exhausted",
        }),
      ],
      peerCatalogs: [
        makePeer({
          environmentId: "env-exhausted",
          label: "ExhaustedBox",
          modelSlug: "gpt-6.3-astra",
          quotaStatus: "exhausted",
        }),
        makePeer({
          environmentId: "env-unknown",
          label: "UnknownQuotaBox",
          modelSlug: "gpt-6.3-astra",
          quotaStatus: "unknown",
        }),
      ],
      peerModelRoutingPriority: [],
    });
    expect(result).toMatchObject({
      kind: "remote",
      environmentId: EnvironmentId.make("env-unknown"),
    });

    const allUnavailable = selectCrossEnvironmentModelCandidate({
      requestedModel: "gpt-6.3-astra",
      localCandidates: [],
      peerCatalogs: [
        makePeer({
          environmentId: "env-offline",
          label: "OfflineBox",
          status: "unreachable",
          modelSlug: "gpt-6.3-astra",
        }),
      ],
      peerModelRoutingPriority: [],
    });
    expect(allUnavailable.kind).toBe("unavailable");
    if (allUnavailable.kind === "unavailable") {
      expect(allUnavailable.canonical.scope).toBe("remote");
      expect(allUnavailable.canonical.reasons).toContain("peer_offline");
    }
  });

  it("sanitizes unavailable reasons to closed enum values without raw provider error strings", () => {
    const reasons = sanitizeProviderUnavailableReasons({
      provider: {
        ...makeProvider({
          instanceId: "codex",
          modelSlug: "gpt-5.4",
          status: "error",
          authStatus: "unauthenticated",
        }),
        message: "secret token sk-12345 failed on /Users/alice/.config",
      },
      orchestrationCapable: true,
      quotaExhausted: true,
    });
    expect(reasons).toEqual(["unauthenticated", "error", "quota_exhausted"]);
  });
});

describe("resolveProviderUnavailableFallback", () => {
  it("fails loudly by default and executes single-hop VirtualModel fallback with cooldown when configured", () => {
    const projectId = ProjectId.make("project:test");
    const remoteEnvId = EnvironmentId.make("env-gm3pro");
    const remoteInstanceId = ProviderInstanceId.make("codex_byok");
    const policyKey = peerProviderPolicyKey(remoteEnvId, remoteInstanceId);

    const localCodex = makeLocalCandidate({
      instanceId: "codex_local",
      modelSlug: "gpt-5.4",
      quotaStatus: "available",
    });
    const localClaude = makeLocalCandidate({
      instanceId: "claude_local",
      driver: "claudeAgent",
      modelSlug: "claude-sonnet-4-6",
      quotaStatus: "available",
    });

    // Default policy ("error") never falls back silently.
    const defaultResult = resolveProviderUnavailableFallback({
      settings: DEFAULT_SERVER_SETTINGS,
      projectId,
      failed: {
        environmentId: remoteEnvId,
        environmentLabel: "GM3Pro",
        providerInstanceId: remoteInstanceId,
        model: "gpt-6.3-astra",
        reason: "linked environment is unreachable",
      },
      localCandidates: [localCodex, localClaude],
      cooldownStore: new VirtualModelFallbackCooldownStore(),
      nowMs: 1_000,
    });
    expect(defaultResult.kind).toBe("none");

    // Configured VirtualModel fallback picks the first healthy local binding and honors cooldown.
    const configuredSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      virtualModels: {
        "local-backup": {
          name: "Local Backup",
          binding: { instanceId: ProviderInstanceId.make("codex_local"), model: "gpt-5.4" },
          fallbackBinding: {
            instanceId: ProviderInstanceId.make("claude_local"),
            model: "claude-sonnet-4-6",
          },
          errorCooldownSeconds: 30,
        },
      },
      peerProviderPolicies: {
        [policyKey]: {
          mode: "virtual-model-fallback",
          virtualModelId: "local-backup",
        },
      },
    };
    const cooldownStore = new VirtualModelFallbackCooldownStore();
    const first = resolveProviderUnavailableFallback({
      settings: configuredSettings,
      projectId,
      failed: {
        environmentId: remoteEnvId,
        environmentLabel: "GM3Pro",
        providerInstanceId: remoteInstanceId,
        model: "gpt-6.3-astra",
        reason: "quota exhausted",
      },
      localCandidates: [localCodex, localClaude],
      cooldownStore,
      nowMs: 10_000,
    });
    expect(first.kind).toBe("fallback");
    if (first.kind === "fallback") {
      expect(first.selection.instanceId).toBe(ProviderInstanceId.make("codex_local"));
      expect(first.attribution).toMatchObject({
        requestedEnvironmentId: remoteEnvId,
        requestedEnvironmentLabel: "GM3Pro",
        requestedInstanceId: remoteInstanceId,
        requestedModel: "gpt-6.3-astra",
        virtualModelId: "local-backup",
        resolvedInstanceId: ProviderInstanceId.make("codex_local"),
        resolvedModel: "gpt-5.4",
      });
    }

    // Putting codex_local on cooldown advances to claude_local.
    cooldownStore.recordFailure(
      "local-backup",
      { instanceId: ProviderInstanceId.make("codex_local"), model: "gpt-5.4" },
      30,
      15_000,
    );
    const second = resolveProviderUnavailableFallback({
      settings: configuredSettings,
      projectId,
      failed: {
        environmentId: remoteEnvId,
        environmentLabel: "GM3Pro",
        providerInstanceId: remoteInstanceId,
        model: "gpt-6.3-astra",
        reason: "quota exhausted",
      },
      localCandidates: [localCodex, localClaude],
      cooldownStore,
      nowMs: 20_000,
    });
    expect(second.kind).toBe("fallback");
    if (second.kind === "fallback") {
      expect(second.selection.instanceId).toBe(ProviderInstanceId.make("claude_local"));
    }

    // errorCooldownSeconds: 0 disables cooldown filtering so codex_local is immediately eligible again.
    const localBackup = configuredSettings.virtualModels?.["local-backup"];
    if (localBackup === undefined) throw new Error("expected local-backup virtual model");
    const zeroCooldown = resolveProviderUnavailableFallback({
      settings: {
        ...configuredSettings,
        virtualModels: {
          "local-backup": {
            ...localBackup,
            errorCooldownSeconds: 0,
          },
        },
      },
      projectId,
      failed: {
        environmentId: remoteEnvId,
        environmentLabel: "GM3Pro",
        providerInstanceId: remoteInstanceId,
        model: "gpt-6.3-astra",
        reason: "quota exhausted",
      },
      localCandidates: [localCodex, localClaude],
      cooldownStore,
      nowMs: 20_000,
    });
    expect(zeroCooldown.kind).toBe("fallback");
    if (zeroCooldown.kind === "fallback") {
      expect(zeroCooldown.selection.instanceId).toBe(ProviderInstanceId.make("codex_local"));
    }
  });
});

describe("RemoteWorkspaceContextGuard", () => {
  it("truncates unified diffs on file/hunk boundaries without exceeding char or UTF-8 budgets", () => {
    const hunkA = "diff --git a/a.ts b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n";
    const hunkB = `diff --git a/b.ts b/b.ts\n@@ -1,2 +1,2 @@\n-${"x".repeat(200)}\n+${"y".repeat(200)}\n`;
    const truncated = truncateDiffByBoundary(`${hunkA}${hunkB}`, 120, 120);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).toBe(hunkA.trimEnd());
    expect(truncated.text).not.toContain("b.ts");
  });

  it.effect(
    "passes clean repos silently, pauses on dirty repos in auto mode, and attaches bounded diff on opt-in",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const repoDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-remote-guard-" });
          const projectId = ProjectId.make("project:dirty-test");

          const runGit = (args: ReadonlyArray<string>) =>
            git.execute({ operation: "test", cwd: repoDir, args });
          yield* runGit(["init"]);
          yield* runGit(["config", "user.email", "dev@example.com"]);
          yield* runGit(["config", "user.name", "Dev"]);
          yield* fs.writeFileString(path.join(repoDir, "app.ts"), "export const v = 1;\n");
          yield* runGit(["add", "app.ts"]);
          yield* runGit(["commit", "-m", "init"]);

          const projectLayer = Layer.succeed(ProjectService.ProjectService, {
            getById: (id: ProjectId) =>
              Effect.succeed(
                id === projectId
                  ? Option.some({
                      id: projectId,
                      title: "Acme App",
                      workspaceRoot: repoDir,
                      repositoryIdentity: null,
                      defaultModelSelection: null,
                      scripts: [],
                      createdAt: "2026-12-29T00:00:00.000Z",
                      updatedAt: "2026-12-29T00:00:00.000Z",
                      deletedAt: null,
                    })
                  : Option.none(),
              ),
          } as unknown as ProjectService.ProjectService["Service"]);

          const clean = yield* prepareRemoteWorkspaceContext({
            parentThreadId: ThreadId.make("thread:parent"),
            sourceProjectId: projectId,
            targetEnvironmentLabel: "GM3Pro",
            basePrompt: "Review app.ts",
          }).pipe(Effect.provide(projectLayer));
          expect(clean.remotePrompt).toBe("Review app.ts");
          expect(clean.attachedLocalDiff).toBeUndefined();

          // Introduce tracked modification and untracked file with secret content.
          yield* fs.writeFileString(path.join(repoDir, "app.ts"), "export const v = 2;\n");
          yield* fs.writeFileString(
            path.join(repoDir, "local-secret.env"),
            "SECRET_KEY=must-not-upload\n",
          );

          // Auto mode pauses with workspace_dirty_confirmation_required.
          const autoErr = yield* prepareRemoteWorkspaceContext({
            parentThreadId: ThreadId.make("thread:parent"),
            sourceProjectId: projectId,
            targetEnvironmentLabel: "GM3Pro",
            basePrompt: "Review app.ts",
            workspaceContextMode: "auto",
          }).pipe(Effect.provide(projectLayer), Effect.flip);
          expect(autoErr.code).toBe("workspace_dirty_confirmation_required");
          expect(autoErr.message).toContain("app.ts");
          expect(autoErr.message).toContain("local-secret.env");

          // Explicit remote-repo-only proceeds without uploading diff.
          const remoteOnly = yield* prepareRemoteWorkspaceContext({
            parentThreadId: ThreadId.make("thread:parent"),
            sourceProjectId: projectId,
            targetEnvironmentLabel: "GM3Pro",
            basePrompt: "Review app.ts",
            workspaceContextMode: "remote-repo-only",
          }).pipe(Effect.provide(projectLayer));
          expect(remoteOnly.remotePrompt).toBe("Review app.ts");
          expect(remoteOnly.attachedLocalDiff).toBeUndefined();

          // Explicit attach-local-diff uploads tracked diff and untracked filename ONLY (not untracked content).
          const attached = yield* prepareRemoteWorkspaceContext({
            parentThreadId: ThreadId.make("thread:parent"),
            sourceProjectId: projectId,
            targetEnvironmentLabel: "GM3Pro",
            basePrompt: "Review app.ts",
            workspaceContextMode: "attach-local-diff",
          }).pipe(Effect.provide(projectLayer));
          expect(attached.attachedLocalDiff).toMatchObject({
            filesChanged: 2,
            truncated: false,
          });
          expect(attached.remotePrompt).toContain("+export const v = 2;");
          expect(attached.remotePrompt).toContain("local-secret.env");
          expect(attached.remotePrompt).not.toContain("must-not-upload");

          // Untracked files nested inside a new untracked directory are enumerated individually (--untracked-files=all).
          yield* fs.makeDirectory(path.join(repoDir, "nested-new"), { recursive: true });
          yield* fs.writeFileString(
            path.join(repoDir, "nested-new", "a.ts"),
            "export const a = 1;\n",
          );
          yield* fs.writeFileString(
            path.join(repoDir, "nested-new", "b.ts"),
            "export const b = 2;\n",
          );
          const nestedAttached = yield* prepareRemoteWorkspaceContext({
            parentThreadId: ThreadId.make("thread:parent"),
            sourceProjectId: projectId,
            targetEnvironmentLabel: "GM3Pro",
            basePrompt: "Review nested",
            workspaceContextMode: "attach-local-diff",
          }).pipe(Effect.provide(projectLayer));
          expect(nestedAttached.attachedLocalDiff?.filesChanged).toBe(4);
          expect(nestedAttached.remotePrompt).toContain("nested-new/a.ts");
          expect(nestedAttached.remotePrompt).toContain("nested-new/b.ts");

          // Base prompt already at the 120,000-char limit must fail loudly rather than overflowing.
          const tooLongErr = yield* prepareRemoteWorkspaceContext({
            parentThreadId: ThreadId.make("thread:parent"),
            sourceProjectId: projectId,
            targetEnvironmentLabel: "GM3Pro",
            basePrompt: "x".repeat(120_000),
            workspaceContextMode: "attach-local-diff",
          }).pipe(Effect.provide(projectLayer), Effect.flip);
          expect(tooLongErr.code).toBe("invalid_request");

          // A huge single staged CJK hunk degrades line-by-line and preserves actual diff body within 120,000 chars.
          const bigCjk = Array.from({ length: 1_500 }, (_, i) => `行${i}:${"汉".repeat(20)}`).join(
            "\n",
          );
          yield* fs.writeFileString(path.join(repoDir, "cjk.txt"), `${bigCjk}\n`);
          yield* runGit(["add", "cjk.txt"]);
          const cjkAttached = yield* prepareRemoteWorkspaceContext({
            parentThreadId: ThreadId.make("thread:parent"),
            sourceProjectId: projectId,
            targetEnvironmentLabel: "GM3Pro",
            basePrompt: "审查中文变更",
            workspaceContextMode: "attach-local-diff",
          }).pipe(Effect.provide(projectLayer));
          expect(cjkAttached.remotePrompt.length).toBeLessThanOrEqual(120_000);
          expect(cjkAttached.attachedLocalDiff?.truncated).toBe(true);
          expect(cjkAttached.remotePrompt).toContain("行0:");
        }).pipe(
          Effect.provide(
            (() => {
              const configLayer = ServerConfig.layerTest(process.cwd(), {
                prefix: "t3-remote-guard-cfg-",
              }).pipe(Layer.provideMerge(NodeServices.layer));
              const base = Layer.mergeAll(configLayer, NodeCrypto.layer);
              return GitVcsDriver.layer.pipe(Layer.provideMerge(base));
            })(),
          ),
        ),
      ),
  );

  it.effect("fails loudly on git exit 128 errors other than not-a-git-repository", () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:dubious");
      const projectLayer = Layer.succeed(ProjectService.ProjectService, {
        getById: () =>
          Effect.succeedSome({
            id: projectId,
            title: "Dubious Repo",
            workspaceRoot: "/tmp/dubious-repo",
            repositoryIdentity: null,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-12-29T00:00:00.000Z",
            updatedAt: "2026-12-29T00:00:00.000Z",
            deletedAt: null,
          }),
      } as unknown as ProjectService.ProjectService["Service"]);
      const gitLayer = Layer.succeed(GitVcsDriver.GitVcsDriver, {
        execute: () =>
          Effect.succeed({
            code: 128,
            exitCode: 128,
            stdout: "",
            stderr: "fatal: detected dubious ownership in repository at '/tmp/dubious-repo'",
          }),
      } as unknown as GitVcsDriver.GitVcsDriver["Service"]);

      const err = yield* prepareRemoteWorkspaceContext({
        sourceProjectId: projectId,
        targetEnvironmentLabel: "GM3Pro",
        basePrompt: "Review repo",
        workspaceContextMode: "auto",
      }).pipe(Effect.provide(Layer.mergeAll(projectLayer, gitLayer)), Effect.flip);
      expect(err.code).toBe("orchestration_error");
      expect(err.message).toContain("remote-repo-only");
    }),
  );
});

describe("quota window expiry and provider fallback policy reset", () => {
  it("does not mark an expired 0% display quota window as exhausted", () => {
    const provider: ServerProvider = {
      ...makeProvider({ instanceId: "codex", modelSlug: "gpt-5.4" }),
      usageLimits: {
        checkedAt: "2026-12-28T00:00:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5h",
            usedPercent: 100,
            resetsAt: "2026-12-28T05:00:00.000Z",
          },
        ],
      },
    };
    const status = resolveProviderQuotaStatus({
      provider,
      model: "gpt-5.4",
      usageLimitSources: [],
      now: Date.parse("2026-12-29T00:00:00.000Z"),
    });
    expect(status).toBe("unknown");
  });

  it("persists explicit error fallback policy reset on upsert so local fallback can be turned off", () => {
    const instanceId = ProviderInstanceId.make("codex");
    const enabled = ServerSettingsModule.applyProviderInstanceMutation(DEFAULT_SERVER_SETTINGS, {
      operation: "upsert",
      instanceId,
      instance: {
        driver: ProviderDriverKind.make("codex"),
        unavailableFallbackPolicy: {
          mode: "virtual-model-fallback",
          virtualModelId: "backup-vm",
        },
      },
    });
    expect(enabled.providerInstances[instanceId]?.unavailableFallbackPolicy).toEqual({
      mode: "virtual-model-fallback",
      virtualModelId: "backup-vm",
    });
    const reset = ServerSettingsModule.applyProviderInstanceMutation(enabled, {
      operation: "upsert",
      instanceId,
      instance: {
        driver: ProviderDriverKind.make("codex"),
        unavailableFallbackPolicy: { mode: "error" },
      },
    });
    expect(reset.providerInstances[instanceId]?.unavailableFallbackPolicy).toEqual({
      mode: "error",
    });
  });
});

describe("PeerModelCatalogService", () => {
  const peerId = EnvironmentId.make("env:legacy-peer");
  const makeLink = (overrides?: Partial<PeerLink>): PeerLink => ({
    environmentId: peerId,
    label: "LegacyBox",
    urls: ["https://legacy.example"],
    access: "full-access",
    linkedAt: DateTime.makeUnsafe("2026-12-29T00:00:00.000Z"),
    expiresAt: DateTime.makeUnsafe("2027-12-29T00:00:00.000Z"),
    lastReachedAt: null,
    lastError: null,
    ...overrides,
  });

  it.effect(
    "omits undeclared legacy args, marks legacy catalogs partial, wakes waiters on leader interrupt, and honors evict/expiry",
    () =>
      Effect.gen(function* () {
        const legacyArgsSeen: Array<Record<string, unknown>> = [];
        let currentLink = makeLink();
        let legacyCallCount = 0;
        let legacyMode: "ok" | "fail" | "block-first" = "ok";
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();

        const catalogLayer = PeerModelCatalogService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(PeerLinks.PeerLinks, {
                disabled: undefined,
                listStored: Effect.sync(() => [currentLink]),
                resolve: () =>
                  Effect.succeed({
                    link: currentLink,
                    baseUrl: "https://legacy.example",
                    token: "tok",
                    capabilities: { peerModelCatalog: false },
                  }),
                linkInvalidations: Stream.empty,
                linkEvents: Stream.empty,
              } as unknown as PeerLinks.PeerLinks["Service"]),
              Layer.succeed(PeerMcpClient.PeerMcpClient, {
                call: (input: {
                  readonly tool: string;
                  readonly arguments: Record<string, unknown>;
                }) =>
                  Effect.gen(function* () {
                    legacyArgsSeen.push(input.arguments);
                    // Simulate older peer strict MCP schema rejecting unknown top-level arguments.
                    for (const key of Object.keys(input.arguments)) {
                      if (key !== "search" && key !== "refresh") {
                        return yield* new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: `Unknown argument "${key}"`,
                        });
                      }
                    }
                    legacyCallCount += 1;
                    if (legacyMode === "fail") {
                      return yield* new PeerLinkError({
                        reason: "unreachable",
                        message: "peer offline",
                      });
                    }
                    if (legacyMode === "block-first" && legacyCallCount === 1) {
                      yield* Deferred.succeed(firstStarted, undefined);
                      yield* Deferred.await(releaseFirst);
                    }
                    return {
                      environmentId: peerId,
                      environmentLabel: "LegacyBox",
                      canDelegate: true,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      providers: [
                        {
                          providerInstanceId: ProviderInstanceId.make("codex_legacy"),
                          driverKind: ProviderDriverKind.make("codex"),
                          displayName: "Codex Legacy",
                          canRunChildTask: true,
                          constraints: [],
                          models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
                        },
                      ],
                    };
                  }),
              } as unknown as PeerMcpClient.PeerMcpClient["Service"]),
              Layer.succeed(HttpClient.HttpClient, {} as never),
              Layer.succeed(
                UsageLimitSources.UsageLimitSources,
                UsageLimitSources.UsageLimitSources.of({
                  current: Effect.succeed([]),
                  streamChanges: Stream.empty,
                  refresh: Effect.void,
                  refreshSource: () => Effect.void,
                  consumeResetCredit: () => Effect.succeed({ outcome: "nothingToReset" }),
                }),
              ),
              ProviderRegistryMock.layer([]),
              ProviderAdapterRegistry.layerFromAdapters([]),
              ServerSettingsModule.layerTest({}).pipe(Layer.orDie),
              Layer.succeed(ServerEnvironment.ServerEnvironment, {
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env:local")),
                getDescriptor: Effect.succeed({
                  environmentId: EnvironmentId.make("env:local"),
                  label: "Local",
                  platform: { os: "darwin", arch: "arm64" },
                  serverVersion: "0.0.0",
                  capabilities: {},
                }),
              } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* PeerModelCatalogService.PeerModelCatalogService;

          // 1. Legacy fallback sends no undeclared `includeLinkedEnvironments` arg and always sets `partial: true`.
          const first = yield* service.listPeerCatalogs();
          expect(legacyArgsSeen[0]).toEqual({});
          expect(first.environments[0]).toMatchObject({
            environmentId: peerId,
            status: "reachable",
            partial: true,
          });

          // 2. Failed legacy refresh maps to unreachable + empty providers instead of swallowing into reachable.
          legacyMode = "fail";
          const failed = yield* service.listPeerCatalogs({ refresh: true });
          expect(failed.environments[0]).toMatchObject({
            environmentId: peerId,
            status: "unreachable",
            providers: [],
          });

          // 3. Leader interruption releases waiting fibers instead of hanging forever.
          yield* service.evict(peerId);
          legacyCallCount = 0;
          legacyMode = "block-first";
          const leader = yield* Effect.forkChild(service.listPeerCatalogs());
          yield* Deferred.await(firstStarted);
          const waiter = yield* Effect.forkChild(service.listPeerCatalogs());
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(leader);
          const waiterResult = yield* Fiber.join(waiter);
          expect(waiterResult.environments[0]?.status).toBe("reachable");

          // 4. Expired link immediately returns status: "expired" even while previous cache entry is within TTL.
          currentLink = makeLink({
            expiresAt: DateTime.makeUnsafe(0),
          });
          const expiredRes = yield* service.listPeerCatalogs();
          expect(expiredRes.environments[0]).toMatchObject({
            environmentId: peerId,
            status: "expired",
            providers: [],
          });
        }).pipe(Effect.provide(catalogLayer));
      }),
  );
});
