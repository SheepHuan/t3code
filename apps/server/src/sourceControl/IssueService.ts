import {
  dedupeIssueSources,
  RequirementIssueError,
  RequirementIssueDetail,
  normalizeGithubIssueHost,
  normalizeGithubIssueSource,
  issueSourceKey,
  issueSourceScopeKey,
  isMeituanServiceEnabled,
  mergeProjectIssueSources,
  projectIssueProvider,
  repositoryIssueKind,
  IssueSource,
  SourceControlProviderError,
  SourceControlProviderKind,
  VcsUnsupportedOperationError,
  type IssueTarget,
  type OrchestrationProjectShell,
  type ServerSettings,
  type RequirementIssueListInput,
  type RequirementIssueListResult,
  type RequirementIssueCreateInput,
  type IssueMetadataInput,
  type IssuePeopleInput,
  type IssueReadInput,
  type RequirementIssueSetStateInput,
  type IssueSourcesInput,
  type IssueSourcesResult,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Equal from "effect/Equal";
import * as Hash from "effect/Hash";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Persistable from "effect/persistence/Persistable";
import * as PersistedCache from "effect/persistence/PersistedCache";
import * as Persistence from "effect/persistence/Persistence";
import * as ServerConfig from "../config.ts";
import * as Projects from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as Settings from "../serverSettings.ts";
import * as Providers from "./SourceControlProviderRegistry.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";
import * as Provider from "@t3tools/source-control-core/server/SourceControlProvider";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";

type Board = NonNullable<Provider.SourceControlProvider["Service"]["issueBoard"]>;
const isUnsupportedVcsOperation = Schema.is(VcsUnsupportedOperationError);
const decodeRequirementIssueDetail = Schema.decodeEffect(
  Schema.fromJsonString(RequirementIssueDetail),
);
const encodeRequirementIssueDetail = Schema.encodeEffect(
  Schema.fromJsonString(RequirementIssueDetail),
);
class DiscoveryKey extends Persistable.Class<{
  payload: {
    readonly cwd: string;
    readonly context: Provider.SourceControlProviderContext;
    readonly key: string;
  };
}>()("IssueSourceDiscovery", {
  primaryKey: ({ key }) => key,
  success: Schema.Array(IssueSource),
  error: SourceControlProviderError,
}) {
  [Equal.symbol](other: unknown): boolean {
    return other instanceof DiscoveryKey && this.key === other.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}
export interface TrackerProjectRoot {
  readonly cwd: string;
  readonly identity: OrchestrationProjectShell["repositoryIdentity"];
}

export class IssueService extends Context.Service<
  IssueService,
  {
    readonly trackerSources: Effect.Effect<
      {
        readonly scratchRoot: Option.Option<string>;
        readonly forProject: (
          project: OrchestrationProjectShell,
          options?: {
            readonly roots?: ReadonlyArray<TrackerProjectRoot>;
            readonly refreshRepository?: boolean;
          },
        ) => Effect.Effect<{
          readonly sources: ReadonlyArray<IssueSource>;
          readonly provider?: IssueSource["provider"];
          readonly failure?: RequirementIssueError;
        }>;
      },
      RequirementIssueError
    >;
    readonly sources: (
      input: typeof IssueSourcesInput.Type,
    ) => Effect.Effect<typeof IssueSourcesResult.Type, RequirementIssueError>;
    readonly list: (
      input: RequirementIssueListInput,
    ) => Effect.Effect<typeof RequirementIssueListResult.Type, RequirementIssueError>;
    readonly read: (
      input: typeof IssueReadInput.Type & {
        readonly includeTransitions?: boolean;
        readonly forceRefresh?: boolean;
      },
    ) => ReturnType<Board["read"]>;
    readonly people: (input: typeof IssuePeopleInput.Type) => ReturnType<Board["people"]>;
    readonly metadata: (input: typeof IssueMetadataInput.Type) => ReturnType<Board["metadata"]>;
    readonly create: (
      input: typeof RequirementIssueCreateInput.Type,
    ) => ReturnType<Board["create"]>;
    readonly setState: (
      input: typeof RequirementIssueSetStateInput.Type,
    ) => ReturnType<Board["setState"]>;
  }
>()("t3/sourceControl/IssueService") {}

export const make = Effect.gen(function* () {
  const projects = yield* Projects.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const settings = yield* Settings.ServerSettingsService;
  const providers = yield* Providers.SourceControlProviderRegistry;
  const meituanCache = yield* Effect.serviceOption(
    MeituanExternalStatusCache.MeituanExternalStatusCache,
  );
  const digester = yield* Digest.Digest;
  const discovery = yield* PersistedCache.make(
    Effect.fn("IssueService.discover")(function* (key: DiscoveryKey) {
      const handle = yield* providers.resolveHandle({ cwd: key.cwd, context: key.context });
      return handle.context && handle.provider.discoverIssueSources
        ? yield* handle.provider.discoverIssueSources({ cwd: key.cwd, context: handle.context })
        : [];
    }),
    {
      storeId: "issue-sources-v1",
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.seconds(30)),
      inMemoryTTL: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.seconds(30)),
      inMemoryCapacity: 256,
    },
  ).pipe(Effect.provide(Persistence.layerKvs));
  const savedSettings = settings.getSettings.pipe(
    Effect.mapError(
      (cause) => new RequirementIssueError({ operation: "settings", reason: "unavailable", cause }),
    ),
  );
  const extraProjectPaths = (project: OrchestrationProjectShell): ReadonlyArray<string> =>
    [
      ...new Set([
        ...(project.workspaceConfig?.roots ?? []).map((root) => root.sourcePath),
        ...(project.trackedFolders ?? []).map((folder) => folder.path),
      ]),
    ].filter((folderPath) => folderPath !== project.workspaceRoot);

  type ResolvedProjectRoot = {
    readonly cwd: string;
    readonly identity: OrchestrationProjectShell["repositoryIdentity"];
    readonly failure?: RequirementIssueError;
  };

  const resolveProjectRoots = Effect.fn("IssueService.resolveProjectRoots")(function* (
    project: OrchestrationProjectShell,
    refreshRepository: boolean,
  ) {
    const primary: ResolvedProjectRoot = {
      cwd: project.workspaceRoot,
      identity: project.repositoryIdentity,
    };
    const extraPaths = extraProjectPaths(project);
    if (extraPaths.length === 0) return [primary] as ReadonlyArray<ResolvedProjectRoot>;
    const extras = yield* Effect.forEach(
      extraPaths,
      (folderPath) =>
        projects.getShell(project.id, folderPath, refreshRepository ? "refresh" : "resolve").pipe(
          Effect.map((shell): ResolvedProjectRoot => ({
            cwd: folderPath,
            identity: Option.isSome(shell) ? shell.value.repositoryIdentity : null,
          })),
          Effect.catch((cause) =>
            Effect.succeed<ResolvedProjectRoot>({
              cwd: folderPath,
              identity: null,
              failure: new RequirementIssueError({
                operation: "repository",
                reason: "unavailable",
                cause,
              }),
            }),
          ),
        ),
      { concurrency: 4 },
    );
    return [primary, ...extras] as ReadonlyArray<ResolvedProjectRoot>;
  });

  const resolveRootSources = Effect.fn("IssueService.resolveRootSources")(function* (
    root: ResolvedProjectRoot,
    saved: ServerSettings,
    refresh: boolean,
    refreshRepository: boolean,
  ) {
    const { cwd, identity } = root;
    const automatic: IssueSource[] = [];
    const originUrl = identity?.origin?.remoteUrl;
    const selected = identity?.issueRepository;
    const remote =
      selected?.locator ??
      (originUrl ? { remoteName: "origin", remoteUrl: originUrl } : identity?.locator);
    const key =
      selected?.canonicalKey ??
      (originUrl ? identity?.origin?.canonicalKey : identity?.canonicalKey);
    const host =
      remote &&
      sourceControlDefinitions.recognizeRemote(
        key && isSshRemoteUrl(remote.remoteUrl) ? `https://${key}` : remote.remoteUrl,
      );
    const context =
      remote && host
        ? {
            remoteName: remote.remoteName,
            remoteUrl: remote.remoteUrl,
            provider: host,
          }
        : null;
    const handle =
      root.failure !== undefined || identity?.hasLocalOrigin || selected === null
        ? undefined
        : yield* providers
            .resolveHandle({
              cwd,
              refresh: refreshRepository,
              ...(context && (selected || context.remoteName === "origin")
                ? { context }
                : { issueRemoteHint: context }),
            })
            .pipe(Effect.result);
    let repository: string | null = null;
    let failure: RequirementIssueError | undefined = root.failure;
    if (handle?._tag === "Success" && handle.success.context) {
      const { provider, context } = handle.success;
      repository =
        provider.repositoryNameFromRemoteUrl?.(context.remoteUrl) ??
        Provider.repositoryPathFromRemoteUrl(context.remoteUrl);
      if (provider.kind === "github" && repository)
        automatic.push({
          provider: "github",
          scope: repository,
          host: new URL(context.provider.baseUrl).host,
        });
      if (
        provider.discoverIssueSources &&
        (provider.kind !== "meituan" || isMeituanServiceEnabled(saved, "requirements"))
      ) {
        const digest = yield* digester.digest(
          Digest.sha256,
          new TextEncoder().encode(normalizeGitRemoteUrl(context.remoteUrl)),
        );
        const key = new DiscoveryKey({
          cwd,
          context,
          key: Hex.encode(digest),
        });
        const result = yield* (
          refresh
            ? discovery.invalidate(key).pipe(Effect.andThen(discovery.get(key)))
            : discovery.get(key)
        ).pipe(Effect.result);
        if (result._tag === "Success") automatic.push(...result.success);
        else
          failure = new RequirementIssueError({
            operation: "discovery",
            reason: "unavailable",
            cause: result.failure,
          });
      }
    } else if (
      handle?._tag === "Failure" &&
      !(
        isUnsupportedVcsOperation(handle.failure.cause) &&
        handle.failure.cause.operation === "VcsDriverRegistry.resolve" &&
        handle.failure.cause.kind === "unknown"
      )
    )
      failure = new RequirementIssueError({
        operation: "repository",
        reason: "unavailable",
        cause: handle.failure,
      });
    const repositoryKind =
      projectIssueProvider(repositoryIssueKind(identity), []) ??
      (handle?._tag === "Success" && handle.success.context
        ? handle.success.provider.kind
        : undefined);
    return {
      cwd,
      repository,
      repositoryKind,
      automatic,
      ...(failure ? { failure } : {}),
    };
  });

  const selectProjectIssueProvider = (
    rootKinds: ReadonlyArray<string | undefined>,
    manual: readonly IssueSource[],
    meituanEnabled: boolean,
  ): string | undefined => {
    const availableProviders: Array<IssueSource["provider"]> = [];
    for (const kind of rootKinds) {
      const provider = projectIssueProvider(kind, []);
      if (
        provider !== undefined &&
        (provider !== "meituan" || meituanEnabled) &&
        !availableProviders.includes(provider)
      ) {
        availableProviders.push(provider);
      }
    }
    if (availableProviders.length > 1) {
      const configured = manual.find((source) =>
        availableProviders.includes(source.provider),
      )?.provider;
      if (configured !== undefined) return configured;
    }
    return availableProviders[0] ?? rootKinds.find((kind) => kind !== undefined);
  };

  const resolveSources = Effect.fn("IssueService.resolveSources")(function* (
    project: OrchestrationProjectShell,
    saved: ServerSettings,
    refresh = false,
    refreshRepository = refresh,
    preResolvedRoots?: ReadonlyArray<ResolvedProjectRoot>,
  ) {
    const { id: projectId, workspaceRoot: cwd } = project;
    const manual = saved.issueProjectSources[projectId] ?? [];
    const meituanEnabled = isMeituanServiceEnabled(saved, "requirements");
    const scratchRoot = yield* managedFolders.scratchRoot;
    const isScratch = Option.isSome(scratchRoot) && cwd === scratchRoot.value;
    const rootResults = isScratch
      ? []
      : yield* Effect.forEach(
          preResolvedRoots ?? (yield* resolveProjectRoots(project, refreshRepository)),
          (root) => resolveRootSources(root, saved, refresh, refreshRepository),
          { concurrency: 4 },
        );
    const automatic: IssueSource[] = [];
    const sourceCwds = new Map<string, string>();
    for (const root of rootResults) {
      for (const source of root.automatic) {
        automatic.push(source);
        const key = issueSourceKey(source);
        if (!sourceCwds.has(key)) sourceCwds.set(key, root.cwd);
      }
    }
    const repository = rootResults.find((root) => root.repository !== null)?.repository ?? null;
    const repositoryKind = selectProjectIssueProvider(
      rootResults.map((root) => root.repositoryKind),
      manual,
      meituanEnabled,
    );
    const rootFailures = rootResults.flatMap((root) =>
      root.failure === undefined ? [] : [{ provider: root.repositoryKind, failure: root.failure }],
    );
    const failure = rootFailures[0]?.failure;
    const effectiveCwd =
      rootResults.find((root) => root.repository !== null || root.repositoryKind !== undefined)
        ?.cwd ?? cwd;
    const sources = normalizedSources(
      mergeProjectIssueSources(automatic, manual, repositoryKind).filter(
        (source) => source.provider !== "meituan" || meituanEnabled,
      ),
    );
    const provider = projectIssueProvider(repositoryKind, automatic.length ? automatic : manual);
    return {
      cwd: effectiveCwd,
      sourceCwds,
      rootFailures,
      projectId,
      repository,
      ...(provider ? { provider } : {}),
      sources,
      manual: sources.length > 0 && manual.some((source) => source.provider === provider),
      ...(failure ? { failure } : {}),
    };
  });
  const projectSources = Effect.fn("IssueService.projectSources")(function* (
    id: IssueTarget["projectId"],
    refresh = false,
    refreshRepository = refresh,
  ) {
    const saved = yield* savedSettings;
    const primaryLookup = yield* projects
      .getShell(id, undefined, refreshRepository ? "refresh" : "resolve")
      .pipe(
        Effect.mapError(
          (cause) =>
            new RequirementIssueError({ operation: "repository", reason: "unavailable", cause }),
        ),
        Effect.result,
      );
    if (primaryLookup._tag === "Failure") {
      // A multi-root project may still have healthy child roots even if its primary folder moved
      // or was deleted; fall back to peek so child roots can still be resolved independently.
      const peeked = yield* projects.getShell(id, undefined, "peek").pipe(Effect.option);
      if (
        Option.isSome(peeked) &&
        Option.isSome(peeked.value) &&
        extraProjectPaths(peeked.value.value).length > 0
      ) {
        const shell = peeked.value.value;
        const resolvedRoots = yield* resolveProjectRoots(shell, refreshRepository);
        const roots: ReadonlyArray<ResolvedProjectRoot> = [
          { cwd: shell.workspaceRoot, identity: null, failure: primaryLookup.failure },
          ...resolvedRoots.slice(1),
        ];
        return yield* resolveSources(shell, saved, refresh, refreshRepository, roots);
      }
      return yield* primaryLookup.failure;
    }
    if (Option.isNone(primaryLookup.success))
      return yield* new RequirementIssueError({ operation: "project", reason: "invalid-target" });
    return yield* resolveSources(primaryLookup.success.value, saved, refresh, refreshRepository);
  });
  const validSource = (source: IssueSource) =>
    source.provider === "meituan"
      ? /^[1-9]\d*$/u.test(source.scope) && source.host === "mep.sankuai.com"
      : /^[\w.-]+\/[\w.-]+$/u.test(source.scope) &&
        normalizeGithubIssueHost(source.host) !== undefined;
  const normalizedSources = (sources: readonly IssueSource[]) =>
    dedupeIssueSources(sources).map(normalizeGithubIssueSource);
  const resolveAll = Effect.fn("IssueService.resolveAll")(function* (
    input: IssueTarget,
    refreshRepository = false,
  ) {
    const resolved = yield* projectSources(input.projectId, false, refreshRepository);
    const host =
      input.host && input.provider === "github"
        ? (normalizeGithubIssueHost(input.host) ?? input.host)
        : input.host;
    const scope = input.scope && issueSourceScopeKey(input.provider, input.scope);
    const sources = resolved.sources.filter(
      (source) =>
        source.provider === input.provider &&
        (!scope || issueSourceScopeKey(source.provider, source.scope) === scope) &&
        (!host || source.host === host),
    );
    for (const source of sources) {
      if (!validSource(source))
        return yield* new RequirementIssueError({ operation: "resolve", reason: "invalid-target" });
    }
    if (!sources.length) {
      const relevantFailure = resolved.rootFailures.find(
        (entry) => entry.provider === undefined || entry.provider === input.provider,
      )?.failure;
      return yield* (
        relevantFailure ??
        new RequirementIssueError({ operation: "resolve", reason: "invalid-target" })
      );
    }
    const provider = yield* providers
      .get(SourceControlProviderKind.make(input.provider))
      .pipe(
        Effect.mapError(
          (cause) =>
            new RequirementIssueError({ operation: "provider", reason: "unsupported", cause }),
        ),
      );
    if (!provider.issueBoard)
      return yield* new RequirementIssueError({ operation: "provider", reason: "unsupported" });
    return sources.map((source) => ({
      cwd: resolved.sourceCwds.get(issueSourceKey(source)) ?? resolved.cwd,
      source,
      board: provider.issueBoard!,
    }));
  });
  const resolve = Effect.fn("IssueService.resolve")(function* (
    input: IssueTarget,
    refreshRepository = false,
  ) {
    const targets = yield* resolveAll(input, refreshRepository);
    if (targets.length !== 1)
      return yield* new RequirementIssueError({ operation: "resolve", reason: "invalid-target" });
    return targets[0]!;
  });
  return IssueService.of({
    trackerSources: Effect.gen(function* () {
      const saved = yield* savedSettings;
      const scratchRoot = yield* managedFolders.scratchRoot;
      return {
        scratchRoot,
        forProject: Effect.fn("IssueService.trackerSources")(function* (
          project: OrchestrationProjectShell,
          options?: {
            readonly roots?: ReadonlyArray<TrackerProjectRoot>;
            readonly refreshRepository?: boolean;
          },
        ) {
          const enabled = isMeituanServiceEnabled(saved, "requirements");
          const refreshRepository = options?.refreshRepository === true;
          const roots: ReadonlyArray<ResolvedProjectRoot> =
            options?.roots ?? (yield* resolveProjectRoots(project, refreshRepository));
          const identities = roots
            .map((root) => root.identity)
            .filter((identity) => identity != null);
          const rawManual = saved.issueProjectSources[project.id] ?? [];
          const kind = selectProjectIssueProvider(
            identities.map((identity) => repositoryIssueKind(identity)),
            rawManual,
            enabled,
          );
          const manual = mergeProjectIssueSources([], rawManual, kind).filter(
            (source) => source.provider !== "meituan" || enabled,
          );
          const selectedProvider = projectIssueProvider(kind, manual);
          const discover =
            !manual.length &&
            ((enabled && selectedProvider === "meituan") ||
              (selectedProvider === "github" &&
                identities.some(
                  (identity) =>
                    repositoryIssueKind(identity) === "github" && identity.provider !== "github",
                )));
          const rootFailure = roots.find((root) => root.failure !== undefined)?.failure;
          const resolved = discover
            ? yield* resolveSources(project, saved, false, refreshRepository, roots)
            : {
                sources: manual,
                ...(selectedProvider ? { provider: selectedProvider } : {}),
                ...(identities.length === 0 && rootFailure !== undefined
                  ? { failure: rootFailure }
                  : {}),
              };
          const valid = resolved.sources.filter(validSource);
          const provider =
            "provider" in resolved && resolved.provider !== undefined
              ? resolved.provider
              : selectedProvider;
          return {
            sources: normalizedSources(valid),
            ...(provider !== undefined ? { provider } : {}),
            ...(valid.length !== resolved.sources.length
              ? {
                  failure: new RequirementIssueError({
                    operation: "resolve",
                    reason: "invalid-target",
                  }),
                }
              : "failure" in resolved && resolved.failure !== undefined
                ? { failure: resolved.failure }
                : {}),
          };
        }),
      };
    }),
    sources: Effect.fn("IssueService.sources")(function* (input) {
      return yield* Effect.forEach(
        [...new Set(input.projectIds)],
        (projectId) =>
          projectSources(projectId, input.refresh).pipe(
            Effect.map(
              ({
                cwd: _cwd,
                sourceCwds: _sourceCwds,
                rootFailures: _rootFailures,
                failure,
                ...result
              }) => ({
                ...result,
                ...(failure ? { error: failure.message } : {}),
              }),
            ),
            Effect.catch((error) =>
              Effect.succeed({
                projectId,
                repository: null,
                sources: [],
                manual: false,
                error: error.message,
              }),
            ),
          ),
        { concurrency: 4 },
      );
    }),
    list: Effect.fn("IssueService.list")(function* (input) {
      if (
        input.provider === "meituan" &&
        !isMeituanServiceEnabled(
          yield* settings.getSettings.pipe(
            Effect.mapError(
              (cause) =>
                new RequirementIssueError({ operation: "list", reason: "unavailable", cause }),
            ),
          ),
          "requirements",
        )
      )
        return { groups: [], failures: [] };
      const scratchRoot = yield* managedFolders.scratchRoot;
      const all = yield* projects
        .listShells(input.projectId ? { projectIds: [input.projectId] } : undefined)
        .pipe(
          Effect.mapError(
            (cause) =>
              new RequirementIssueError({ operation: "projects", reason: "unavailable", cause }),
          ),
          Effect.map((projects) =>
            projects.filter(
              (project) =>
                !project.archivedAt &&
                !(Option.isSome(scratchRoot) && project.workspaceRoot === scratchRoot.value),
            ),
          ),
        );
      const targets = yield* Effect.forEach(
        all,
        (project) =>
          resolveAll({ projectId: project.id, provider: input.provider }).pipe(
            Effect.map((targets) => ({ projectId: project.id, targets })),
            Effect.result,
          ),
        { concurrency: 4 },
      );
      const distinct = new Map<
        string,
        {
          target: { cwd: string; source: IssueSource; board: Board };
          projectIds: Array<(typeof all)[number]["id"]>;
        }
      >();
      const failures: Array<(typeof RequirementIssueListResult.Type)["failures"][number]> = [];
      for (let index = 0; index < targets.length; index++) {
        const entry = targets[index]!;
        if (entry._tag === "Failure") {
          if (entry.failure.reason !== "invalid-target" || input.projectId)
            failures.push({ projectId: all[index]!.id, reason: entry.failure.message });
          continue;
        }
        const { projectId, targets: resolvedTargets } = entry.success;
        for (const target of resolvedTargets) {
          const key = issueSourceKey(target.source);
          const existing = distinct.get(key);
          if (existing) {
            if (!existing.projectIds.includes(projectId)) existing.projectIds.push(projectId);
          } else distinct.set(key, { target, projectIds: [projectId] });
        }
      }
      const groups = yield* Effect.forEach(
        [...distinct.values()],
        ({ target, projectIds }) =>
          target.board.search({ ...input, ...target }).pipe(
            Effect.map((result) => ({ ...result, source: target.source, projectIds })),
            Effect.catch((error) => {
              failures.push({ projectId: projectIds[0]!, reason: error.message });
              return Effect.succeed(null);
            }),
          ),
        { concurrency: 2 },
      );
      return { groups: groups.filter((entry) => entry !== null), failures };
    }),
    read: Effect.fn("IssueService.read")(function* (input) {
      const target = yield* resolve(input);
      if (target.source.provider !== "meituan" || Option.isNone(meituanCache)) {
        return yield* target.board.read({ ...input, ...target });
      }
      const cache = meituanCache.value;
      const includeTransitions = input.includeTransitions !== false;
      const cacheKey = (transitions: boolean) =>
        MeituanExternalStatusCache.meituanMepIssueCacheKey({
          scope: target.source.scope,
          id: input.id,
          includeTransitions: transitions,
        });
      const readCache = (transitions: boolean) =>
        cache.get({
          service: "requirements",
          kind: "mep_issue",
          canonicalKey: cacheKey(transitions),
          ttlMs: (entry) =>
            entry.state === "done"
              ? MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_DONE_TTL_MS
              : MeituanExternalStatusCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS,
        });
      if (input.forceRefresh !== true) {
        const hit = yield* readCache(includeTransitions);
        if (Option.isSome(hit)) {
          const decoded = yield* decodeRequirementIssueDetail(hit.value.payloadJson).pipe(
            Effect.option,
          );
          if (Option.isSome(decoded)) return decoded.value;
        }
        if (!includeTransitions) {
          const transitionsHit = yield* readCache(true);
          if (Option.isSome(transitionsHit)) {
            const decoded = yield* decodeRequirementIssueDetail(
              transitionsHit.value.payloadJson,
            ).pipe(Effect.option);
            if (Option.isSome(decoded)) return { ...decoded.value, transitions: [] };
          }
        }
      }
      const { forceRefresh: _forceRefresh, ...boardInput } = input;
      const detail = yield* target.board.read({ ...boardInput, ...target });
      const isDone = detail.stateCategory === "done";
      const state = detail.stateCategory;
      const put = (transitions: boolean, value: RequirementIssueDetail) =>
        encodeRequirementIssueDetail(value).pipe(
          Effect.option,
          Effect.flatMap((encoded) =>
            Option.isSome(encoded)
              ? cache.put({
                  service: "requirements",
                  kind: "mep_issue",
                  canonicalKey: cacheKey(transitions),
                  state,
                  isTerminal: false,
                  payloadJson: encoded.value,
                })
              : Effect.void,
          ),
        );
      if (includeTransitions) {
        yield* put(true, detail);
        yield* put(false, { ...detail, transitions: [] });
      } else {
        yield* put(false, detail);
      }
      if (input.forceRefresh === true || !isDone) {
        yield* cache.invalidate([
          ...(includeTransitions
            ? []
            : [{ kind: "mep_issue" as const, canonicalKey: cacheKey(true) }]),
          {
            kind: "mep_tracker_issue",
            canonicalKey: MeituanExternalStatusCache.meituanMepTrackerIssueCacheKey({
              scope: target.source.scope,
              id: input.id,
            }),
          },
        ]);
      }
      return detail;
    }),
    people: Effect.fn("IssueService.people")(function* (input) {
      const target = yield* resolve(input);
      return yield* target.board.people({ ...input, ...target });
    }),
    metadata: Effect.fn("IssueService.metadata")(function* (input) {
      const target = yield* resolve(input);
      return yield* target.board.metadata({ ...input, ...target });
    }),
    create: Effect.fn("IssueService.create")(function* (input) {
      const target = yield* resolve(input, true);
      return yield* target.board.create({ ...input, ...target });
    }),
    setState: Effect.fn("IssueService.setState")(function* (input) {
      const target = yield* resolve(input, true);
      const write = target.board.setState({ ...input, ...target });
      return yield* target.source.provider === "meituan" && Option.isSome(meituanCache)
        ? write.pipe(
            Effect.ensuring(
              meituanCache.value.invalidate(
                MeituanExternalStatusCache.meituanMepIssueInvalidationEntries(
                  target.source.scope,
                  input.id,
                ),
              ),
            ),
          )
        : write;
    }),
  });
});
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return Layer.effect(IssueService, make).pipe(
      Layer.provide(
        KeyValueStore.layerFileSystem(path.join(config.providerStatusCacheDir, "issue-sources")),
      ),
    );
  }),
);
