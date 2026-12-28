import { isMeituanServiceEnabled } from "@t3tools/contracts";
import { normalizeRepositoryPath } from "@t3tools/source-control-meituan/shared/gitAnchor";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as Settings from "../serverSettings.ts";

const DEFAULT_PLUS_BASE_URL = "http://plus.sankuai.com";
const REQUEST_TIMEOUT = "10 seconds";
const MAX_RESPONSE_BYTES = 2_000_000;
const BINDING_POSITIVE_TTL_MS = 30 * 60 * 1000;
const BINDING_NEGATIVE_TTL_MS = 10 * 60 * 1000;
const LIVE_SNAPSHOT_TTL_MS = 45 * 1000;
const MAX_MEMORY_CACHE_ENTRIES = 256;

const ENVIRONMENTS: Readonly<Record<string, { readonly name: string; readonly id: number }>> = {
  prod: { name: "prod", id: 1 },
  production: { name: "prod", id: 1 },
  prd: { name: "prod", id: 1 },
  online: { name: "prod", id: 1 },
  staging: { name: "staging", id: 2 },
  stage: { name: "staging", id: 2 },
  st: { name: "staging", id: 2 },
  test: { name: "test", id: 3 },
  testing: { name: "test", id: 3 },
  qa: { name: "test", id: 3 },
  dev: { name: "dev", id: 5 },
  development: { name: "dev", id: 5 },
};

const IdSchema = Schema.Union([Schema.Number, Schema.String]);

const ReleaseBindingItem = Schema.Struct({
  id: IdSchema,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  bindAppKey: Schema.optional(Schema.NullOr(Schema.String)),
  release_type: Schema.optional(Schema.NullOr(Schema.String)),
  releaseType: Schema.optional(Schema.NullOr(Schema.String)),
  repository: Schema.optional(Schema.NullOr(Schema.String)),
});
const ReleaseBindingsResponse = Schema.Struct({
  code: Schema.optional(Schema.Number),
  data: Schema.optional(Schema.NullOr(Schema.Array(ReleaseBindingItem))),
});

const InUsePackageItem = Schema.Struct({
  Id: IdSchema,
  Name: Schema.optional(Schema.NullOr(Schema.String)),
  PackageName: Schema.optional(Schema.NullOr(Schema.String)),
  Commit: Schema.optional(Schema.NullOr(Schema.String)),
  Label: Schema.optional(Schema.NullOr(Schema.String)),
  Percentage: Schema.optional(Schema.NullOr(Schema.Number)),
  PercentageDecimal: Schema.optional(Schema.NullOr(Schema.Number)),
  LatestDeployTime: Schema.optional(Schema.NullOr(Schema.String)),
  IsDeploySuccess: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const PipelinePackage = Schema.Struct({
  Id: Schema.optional(Schema.NullOr(IdSchema)),
  Name: Schema.optional(Schema.NullOr(Schema.String)),
});
const PipelineItem = Schema.Struct({
  Id: IdSchema,
  ReleaseId: Schema.optional(Schema.NullOr(IdSchema)),
  Commit: Schema.optional(Schema.NullOr(Schema.String)),
  Label: Schema.optional(Schema.NullOr(Schema.String)),
  Status: Schema.optional(Schema.NullOr(Schema.String)),
  State: Schema.optional(Schema.NullOr(Schema.String)),
  Finished: Schema.optional(Schema.NullOr(Schema.Boolean)),
  FinishedTime: Schema.optional(Schema.NullOr(Schema.String)),
  Package: Schema.optional(Schema.NullOr(PipelinePackage)),
});

const PackageListItem = Schema.Struct({
  Id: IdSchema,
  IsDeploySuccess: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const CachedBindingPayload = Schema.Struct({
  kind: Schema.Literals(["bound", "not_bound"]),
  id: Schema.optional(Schema.String),
  releaseType: Schema.optional(Schema.NullOr(Schema.String)),
  repository: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeBindings = Schema.decodeUnknownEffect(ReleaseBindingsResponse);
const decodeInUseItem = Schema.decodeUnknownEffect(InUsePackageItem);
const decodePipelineItem = Schema.decodeUnknownEffect(PipelineItem);
const decodePackageItem = Schema.decodeUnknownEffect(PackageListItem);
const decodeCachedBinding = Schema.decodeEffect(Schema.fromJsonString(CachedBindingPayload));
const encodeCachedBinding = Schema.encodeEffect(Schema.fromJsonString(CachedBindingPayload));
const decodeUnknownJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export class PlusReleaseError extends Schema.TaggedError<
  PlusReleaseError,
  { readonly brand: unique symbol }
>()("PlusReleaseError", {
  operation: Schema.String,
  reason: Schema.Literals(["http-failed", "timeout", "invalid-response", "unavailable"]),
  status: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "http-failed":
        return `Plus returned HTTP ${this.status ?? "error"}.`;
      case "timeout":
        return "The Plus release query timed out.";
      case "invalid-response":
        return "Plus returned an invalid response.";
      case "unavailable":
        return "Could not query the Plus release service.";
    }
  }
}
const isPlusReleaseError = Schema.is(PlusReleaseError);

export interface PlusInUsePackage {
  readonly id: string;
  readonly name: string | null;
  readonly packageName: string | null;
  readonly commitSha: string | null;
  readonly label: string | null;
  readonly percentage: number;
  readonly latestDeployTime: string | null;
  readonly isDeploySuccess: boolean;
  readonly deployConfirmed: boolean;
}

export interface PlusPipeline {
  readonly id: string;
  readonly commitSha: string | null;
  readonly label: string | null;
  readonly status: string | null;
  readonly state: string | null;
  readonly finished: boolean;
  readonly finishedAt: string | null;
  readonly packageId: string | null;
  readonly packageName: string | null;
}

export type PlusLiveRelease =
  | { readonly kind: "not_bound" }
  | { readonly kind: "unsupported_target"; readonly target: string }
  | {
      readonly kind: "live";
      readonly releaseId: string;
      readonly releaseType: string | null;
      readonly environment: string;
      readonly inUsePackages: ReadonlyArray<PlusInUsePackage>;
      readonly latestSuccessfulPipeline: PlusPipeline | null;
      readonly recentPipelines: ReadonlyArray<PlusPipeline>;
      readonly hasConfirmedDeploySuccess: boolean;
    };

export interface InspectLiveReleaseInput {
  readonly appkey: string;
  readonly target: string;
  readonly repository?: string | null;
  readonly forceRefresh?: boolean;
}

type ReleaseBinding =
  | { readonly kind: "not_bound" }
  | {
      readonly kind: "bound";
      readonly id: string;
      readonly releaseType: string | null;
      readonly repository: string | null;
    };

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const findArrayField = (
  value: unknown,
  keys: ReadonlyArray<string>,
  depth = 0,
): ReadonlyArray<unknown> => {
  if (Array.isArray(value)) return value;
  if (depth > 3) return [];
  const record = asRecord(value);
  if (record === null) return [];
  for (const key of keys) {
    if (!(key in record)) continue;
    const found = findArrayField(record[key], keys, depth + 1);
    if (found.length > 0) return found;
  }
  return [];
};

const normalizeCommitSha = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim().toLowerCase() ?? "";
  return /^[0-9a-f]{40}$/u.test(trimmed) ? trimmed : null;
};

const resolveEnvironment = (target: string) => ENVIRONMENTS[target.trim().toLowerCase()] ?? null;

const isPipelineSuccess = (pipeline: PlusPipeline): boolean =>
  pipeline.status?.toLowerCase() === "success" &&
  pipeline.state?.toLowerCase() === "finished" &&
  pipeline.finished === true;

const pipelineMatchesPackage = (
  pipeline: PlusPipeline,
  pkg: { readonly id: string; readonly commitSha: string | null },
): boolean =>
  (pipeline.packageId !== null && pipeline.packageId === pkg.id) ||
  (pipeline.commitSha !== null && pkg.commitSha !== null && pipeline.commitSha === pkg.commitSha);

export class PlusReleaseService extends Context.Service<
  PlusReleaseService,
  {
    readonly inspectLiveRelease: (
      input: InspectLiveReleaseInput,
    ) => Effect.Effect<PlusLiveRelease, PlusReleaseError>;
  }
>()("t3/work-items/PlusReleaseService") {}

const make = Effect.fn("PlusReleaseService.make")(function* (baseUrl: string) {
  const httpClient = yield* HttpClient.HttpClient;
  const settings = yield* Settings.ServerSettingsService;
  const meituanCacheOption = yield* Effect.serviceOption(
    MeituanExternalStatusCache.MeituanExternalStatusCache,
  );
  const memoryBindings = new Map<
    string,
    { readonly expiresAtMs: number; readonly value: ReleaseBinding }
  >();
  const liveSnapshots = new Map<
    string,
    { readonly expiresAtMs: number; readonly value: PlusLiveRelease }
  >();

  const storeBounded = <T extends { readonly expiresAtMs: number }>(
    map: Map<string, T>,
    key: string,
    entry: T,
    now: number,
  ) => {
    map.delete(key);
    map.set(key, entry);
    for (const [entryKey, existing] of map) {
      if (existing.expiresAtMs <= now) map.delete(entryKey);
    }
    while (map.size > MAX_MEMORY_CACHE_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  };

  const requestJson = Effect.fnUntraced(function* (operation: string, url: string) {
    return yield* httpClient.execute(HttpClientRequest.get(url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) => {
        if (response.status < 200 || response.status >= 300) {
          return Effect.fail(
            new PlusReleaseError({
              operation,
              reason: "http-failed",
              status: response.status,
            }),
          );
        }
        return response.text.pipe(
          Effect.mapError(
            (cause) => new PlusReleaseError({ operation, reason: "unavailable", cause }),
          ),
          Effect.flatMap((text) => {
            if (text.length > MAX_RESPONSE_BYTES) {
              return Effect.fail(new PlusReleaseError({ operation, reason: "invalid-response" }));
            }
            return decodeUnknownJson(text).pipe(
              Effect.mapError(
                (cause) => new PlusReleaseError({ operation, reason: "invalid-response", cause }),
              ),
            );
          }),
        );
      }),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () => Effect.fail(new PlusReleaseError({ operation, reason: "timeout" })),
      }),
      Effect.mapError((cause) =>
        isPlusReleaseError(cause)
          ? cause
          : new PlusReleaseError({ operation, reason: "unavailable", cause }),
      ),
    );
  });

  const selectRelease = (
    releases: ReadonlyArray<typeof ReleaseBindingItem.Type>,
    appkey: string,
    repository: string | null,
  ): ReleaseBinding | null => {
    const normalizedRepository =
      repository === null || repository.trim().length === 0
        ? ""
        : normalizeRepositoryPath(repository);
    let matched: ReadonlyArray<(typeof releases)[number]>;
    if (normalizedRepository.length > 0) {
      const byRepository = releases.filter(
        (release) =>
          release.repository !== null &&
          release.repository !== undefined &&
          release.repository.trim().length > 0 &&
          normalizeRepositoryPath(release.repository) === normalizedRepository,
      );
      if (byRepository.length > 0) {
        matched = byRepository;
      } else if (releases.length === 1 && (releases[0]!.repository ?? "").trim().length === 0) {
        matched = [releases[0]!];
      } else {
        matched = [];
      }
    } else {
      matched =
        releases.length === 1
          ? [...releases]
          : releases.filter(
              (release) =>
                (release.bindAppKey ?? "").trim().toLowerCase() === appkey.trim().toLowerCase(),
            );
    }
    if (matched.length !== 1) return null;
    const selected = matched[0]!;
    const id = String(selected.id).trim();
    if (id.length === 0) return null;
    const releaseType = (selected.release_type ?? selected.releaseType ?? "").trim() || null;
    const releaseRepository = selected.repository?.trim() || null;
    return { kind: "bound", id, releaseType, repository: releaseRepository };
  };

  const writeBindingCache = Effect.fnUntraced(function* (key: string, binding: ReleaseBinding) {
    const payloadJson = yield* encodeCachedBinding(
      binding.kind === "bound"
        ? {
            kind: "bound" as const,
            id: binding.id,
            ...(binding.releaseType === null ? {} : { releaseType: binding.releaseType }),
            ...(binding.repository === null ? {} : { repository: binding.repository }),
          }
        : { kind: "not_bound" as const },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new PlusReleaseError({
            operation: "PlusReleaseService.readBinding",
            reason: "unavailable",
            cause,
          }),
      ),
    );
    if (Option.isSome(meituanCacheOption)) {
      yield* meituanCacheOption.value.put({
        service: "requirements",
        kind: "plus_release_binding",
        canonicalKey: key,
        state: binding.kind === "bound" ? "bound" : "not_bound",
        isTerminal: false,
        payloadJson,
      });
      return;
    }
    const now = yield* Clock.currentTimeMillis;
    storeBounded(
      memoryBindings,
      key,
      {
        expiresAtMs:
          now + (binding.kind === "bound" ? BINDING_POSITIVE_TTL_MS : BINDING_NEGATIVE_TTL_MS),
        value: binding,
      },
      now,
    );
  });

  const readBindingCache = Effect.fnUntraced(function* (
    key: string,
  ): Effect.fn.Return<ReleaseBinding | null> {
    if (Option.isSome(meituanCacheOption)) {
      const cached = yield* meituanCacheOption.value.get({
        service: "requirements",
        kind: "plus_release_binding",
        canonicalKey: key,
        ttlMs: (entry) =>
          entry.state === "bound" ? BINDING_POSITIVE_TTL_MS : BINDING_NEGATIVE_TTL_MS,
      });
      if (Option.isNone(cached)) return null;
      const decoded = yield* decodeCachedBinding(cached.value.payloadJson).pipe(Effect.option);
      if (Option.isNone(decoded)) return null;
      const payload = decoded.value;
      if (payload.kind === "not_bound" || payload.id === undefined) return { kind: "not_bound" };
      return {
        kind: "bound",
        id: payload.id,
        releaseType: payload.releaseType ?? null,
        repository: payload.repository ?? null,
      };
    }
    const cached = memoryBindings.get(key);
    if (cached === undefined) return null;
    const now = yield* Clock.currentTimeMillis;
    return now < cached.expiresAtMs ? cached.value : null;
  });

  const readBinding = Effect.fnUntraced(function* (input: {
    readonly appkey: string;
    readonly repository: string | null;
    readonly forceRefresh: boolean;
  }) {
    const key = MeituanExternalStatusCache.meituanPlusReleaseBindingCacheKey({
      appkey: input.appkey,
      repository: input.repository,
    });
    if (!input.forceRefresh) {
      const cached = yield* readBindingCache(key);
      if (cached !== null) return cached;
    }
    const operation = "PlusReleaseService.readBinding";
    const response = yield* requestJson(
      operation,
      `${baseUrl}/api/v2/appkeys/${encodeURIComponent(input.appkey)}/releases?relation_type=bind`,
    );
    const decoded = yield* decodeBindings(response).pipe(
      Effect.mapError(
        (cause) => new PlusReleaseError({ operation, reason: "invalid-response", cause }),
      ),
    );
    if (decoded.code !== undefined && decoded.code !== 0) {
      return yield* new PlusReleaseError({ operation, reason: "invalid-response" });
    }
    const selected = selectRelease(decoded.data ?? [], input.appkey, input.repository);
    const binding: ReleaseBinding = selected ?? { kind: "not_bound" };
    yield* writeBindingCache(key, binding);
    return binding;
  });

  const inspectLiveRelease = Effect.fn("PlusReleaseService.inspectLiveRelease")(
    function* (
      input: InspectLiveReleaseInput,
    ): Effect.fn.Return<PlusLiveRelease, PlusReleaseError> {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new PlusReleaseError({
              operation: "PlusReleaseService.inspectLiveRelease",
              reason: "unavailable",
              cause,
            }),
        ),
      );
      if (!isMeituanServiceEnabled(currentSettings, "requirements")) return { kind: "not_bound" };
      const target = input.target.trim();
      const environment = resolveEnvironment(target);
      if (environment === null) return { kind: "unsupported_target", target: input.target };
      const appkey = input.appkey.trim();
      if (appkey.length === 0) return { kind: "not_bound" };
      const repository = input.repository?.trim() || null;
      const forceRefresh = input.forceRefresh === true;
      const liveKey = `${appkey.toLowerCase()}|${environment.name}|${
        repository === null ? "" : normalizeRepositoryPath(repository)
      }`;
      if (!forceRefresh) {
        const cached = liveSnapshots.get(liveKey);
        if (cached !== undefined) {
          const now = yield* Clock.currentTimeMillis;
          if (now < cached.expiresAtMs) return cached.value;
        }
      }
      const remember = (value: PlusLiveRelease) =>
        Clock.currentTimeMillis.pipe(
          Effect.tap((now) =>
            Effect.sync(() => {
              storeBounded(
                liveSnapshots,
                liveKey,
                {
                  expiresAtMs: now + LIVE_SNAPSHOT_TTL_MS,
                  value,
                },
                now,
              );
            }),
          ),
          Effect.as(value),
        );

      const binding = yield* readBinding({ appkey, repository, forceRefresh });
      if (binding.kind === "not_bound") return yield* remember({ kind: "not_bound" });

      const releaseId = encodeURIComponent(binding.id);
      const inUseUrl = `${baseUrl}/ci/release/${releaseId}/package/inuse/list?env=${encodeURIComponent(
        environment.name,
      )}`;
      const pipelineListUrl = `${baseUrl}/api/release/${releaseId}/workflow/pipeline/list?limit=20&env=${encodeURIComponent(
        String(environment.id),
      )}`;
      const [inUseResponse, pipelineResponse] = yield* Effect.all(
        [
          requestJson("PlusReleaseService.inuse", inUseUrl),
          requestJson("PlusReleaseService.pipelines", pipelineListUrl),
        ],
        { concurrency: 2 },
      );

      const inUseRaw = findArrayField(inUseResponse, [
        "list",
        "List",
        "items",
        "Items",
        "data",
        "Data",
      ]);
      const pipelineRaw = findArrayField(pipelineResponse, [
        "List",
        "list",
        "items",
        "Items",
        "data",
        "Data",
      ]);
      const inUseDecoded = yield* Effect.forEach(inUseRaw, (item) =>
        decodeInUseItem(item).pipe(Effect.option),
      );
      const pipelineDecoded = yield* Effect.forEach(pipelineRaw, (item) =>
        decodePipelineItem(item).pipe(Effect.option),
      );

      const pipelines: ReadonlyArray<PlusPipeline> = pipelineDecoded.flatMap((decoded) => {
        if (Option.isNone(decoded)) return [];
        const item = decoded.value;
        const pkg = item.Package ?? null;
        return [
          {
            id: String(item.Id).trim(),
            commitSha: normalizeCommitSha(item.Commit),
            label: item.Label ?? null,
            status: item.Status ?? null,
            state: item.State ?? null,
            finished: item.Finished === true,
            finishedAt: item.FinishedTime ?? null,
            packageId: pkg?.Id === null || pkg?.Id === undefined ? null : String(pkg.Id).trim(),
            packageName: pkg?.Name ?? null,
          },
        ];
      });
      const recentPipelines = [...pipelines].sort((left, right) => {
        const leftTime = left.finishedAt ? Date.parse(left.finishedAt) : Number.NaN;
        const rightTime = right.finishedAt ? Date.parse(right.finishedAt) : Number.NaN;
        if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return rightTime - leftTime;
        if (Number.isFinite(leftTime)) return -1;
        if (Number.isFinite(rightTime)) return 1;
        return 0;
      });
      const successfulPipelines = recentPipelines.filter(isPipelineSuccess);
      const latestSuccessfulPipeline = successfulPipelines[0] ?? null;

      const basePackages: Array<PlusInUsePackage> = inUseDecoded.flatMap((decoded) => {
        if (Option.isNone(decoded)) return [];
        const item = decoded.value;
        const id = String(item.Id).trim();
        const rawPercentageDecimal = item.PercentageDecimal;
        const percentage =
          typeof rawPercentageDecimal === "number" &&
          Number.isFinite(rawPercentageDecimal) &&
          rawPercentageDecimal > 0
            ? rawPercentageDecimal <= 1
              ? rawPercentageDecimal * 100
              : rawPercentageDecimal
            : (item.Percentage ?? 0);
        const commitSha = normalizeCommitSha(item.Commit);
        const pkg = {
          id,
          name: item.Name ?? null,
          packageName: item.PackageName ?? null,
          commitSha,
          label: item.Label ?? null,
          percentage,
          latestDeployTime: item.LatestDeployTime ?? null,
          isDeploySuccess: item.IsDeploySuccess === true,
          deployConfirmed: successfulPipelines.some((pipeline) =>
            pipelineMatchesPackage(pipeline, { id, commitSha }),
          ),
        };
        return [pkg];
      });

      let inUsePackages: ReadonlyArray<PlusInUsePackage> = basePackages;
      if (inUsePackages.some((pkg) => !pkg.deployConfirmed)) {
        const packageListOutcome = yield* requestJson(
          "PlusReleaseService.packages",
          `${baseUrl}/ci/release/${releaseId}/package/list?env=${encodeURIComponent(
            environment.name,
          )}`,
        ).pipe(Effect.option);
        if (Option.isSome(packageListOutcome)) {
          const packageRaw = findArrayField(packageListOutcome.value, [
            "list",
            "List",
            "items",
            "Items",
            "data",
            "Data",
          ]);
          const packageDecoded = yield* Effect.forEach(packageRaw, (item) =>
            decodePackageItem(item).pipe(Effect.option),
          );
          const deploySuccessById = new Map<string, boolean>();
          for (const decoded of packageDecoded) {
            if (Option.isNone(decoded)) continue;
            deploySuccessById.set(
              String(decoded.value.Id).trim(),
              decoded.value.IsDeploySuccess === true,
            );
          }
          inUsePackages = inUsePackages.map((pkg) =>
            !pkg.deployConfirmed && deploySuccessById.get(pkg.id) === true
              ? { ...pkg, deployConfirmed: true }
              : pkg,
          );
        }
      }

      const releaseType = binding.releaseType;
      const hasConfirmedDeploySuccess =
        inUsePackages.length > 0
          ? inUsePackages.every((pkg) => pkg.deployConfirmed)
          : releaseType?.toLowerCase() === "web" && latestSuccessfulPipeline !== null;
      return yield* remember({
        kind: "live",
        releaseId: binding.id,
        releaseType,
        environment: environment.name,
        inUsePackages,
        latestSuccessfulPipeline,
        recentPipelines,
        hasConfirmedDeploySuccess,
      });
    },
    Effect.mapError((cause) =>
      isPlusReleaseError(cause)
        ? cause
        : new PlusReleaseError({
            operation: "PlusReleaseService.inspectLiveRelease",
            reason: "unavailable",
            cause,
          }),
    ),
  );

  return { inspectLiveRelease };
});

export const layerWithBaseUrl = (baseUrl: string) =>
  Layer.effect(PlusReleaseService, make(baseUrl));

export const layer = layerWithBaseUrl(DEFAULT_PLUS_BASE_URL);
