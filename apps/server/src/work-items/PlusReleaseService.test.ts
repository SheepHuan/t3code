import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  HttpClient,
  type HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import * as Settings from "../serverSettings.ts";
import * as PlusRelease from "./PlusReleaseService.ts";

interface ResponseSpec {
  readonly status?: number;
  readonly body?: unknown;
}

const makeHarness = (
  route: (url: string) => ResponseSpec | undefined,
  settingsOverride: Partial<typeof DEFAULT_SERVER_SETTINGS> = {},
) => {
  const requests: Array<string> = [];
  const httpClient: HttpClient.HttpClient = HttpClient.makeWith(
    (effect: Effect.Effect<HttpClientRequest.HttpClientRequest, HttpClientError.HttpClientError>) =>
      Effect.flatMap(effect, (request) =>
        Effect.suspend(() => {
          requests.push(request.url);
          const spec = route(request.url);
          if (spec === undefined) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("not found", { status: 404 })),
            );
          }
          const body = typeof spec.body === "string" ? spec.body : JSON.stringify(spec.body ?? {});
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(body, {
                status: spec.status ?? 200,
                headers: { "content-type": "application/json" },
              }),
            ),
          );
        }),
      ),
    Effect.succeed,
  );
  const settings = Settings.ServerSettingsService.layerTest({
    meituanIntegrationEnabled: true,
    meituanRequirementsEnabled: true,
    ...settingsOverride,
  });
  return {
    requests,
    layer: PlusRelease.layerWithBaseUrl("http://plus.test").pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, httpClient)),
      Layer.provide(settings),
    ),
  };
};

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const shaC = "c".repeat(40);

const binding = (input: {
  readonly id: number;
  readonly repository?: string;
  readonly bindAppKey?: string;
  readonly releaseType?: string;
}) => ({
  id: input.id,
  name: "service",
  bindAppKey: input.bindAppKey ?? "com.acme.svc",
  release_type: input.releaseType ?? "release",
  ...(input.repository === undefined ? {} : { repository: input.repository }),
});

const pipeline = (input: {
  readonly id: number;
  readonly commit: string;
  readonly packageId?: number;
  readonly finishedTime: string;
  readonly status?: string;
  readonly state?: string;
  readonly finished?: boolean;
}) => ({
  Id: input.id,
  Commit: input.commit,
  Status: input.status ?? "success",
  State: input.state ?? "finished",
  Finished: input.finished ?? true,
  FinishedTime: input.finishedTime,
  ...(input.packageId === undefined ? {} : { Package: { Id: input.packageId, Name: "pkg" } }),
});

it.effect("binds an appkey to one release by normalized repository and caches the binding", () =>
  Effect.gen(function* () {
    const harness = makeHarness((url) => {
      if (url.includes("/api/v2/appkeys/com.acme.svc/releases?relation_type=bind"))
        return {
          body: {
            code: 0,
            data: [
              binding({ id: 1001, repository: "scm/team/service" }),
              binding({ id: 1002, repository: "team/other" }),
            ],
          },
        };
      if (url.includes("/ci/release/1001/package/inuse/list?env=prod"))
        return {
          body: {
            list: [
              {
                Id: 10,
                Name: "pkg",
                PackageName: "com.acme.svc",
                Commit: shaA,
                Label: "v1",
                Percentage: 50,
                PercentageDecimal: 0.5,
                LatestDeployTime: "2026-12-27T10:00:00+08:00",
                IsDeploySuccess: false,
              },
              {
                Id: 11,
                Name: "pkg",
                PackageName: "com.acme.svc",
                Commit: shaB,
                Label: "v2",
                Percentage: 50,
                PercentageDecimal: 0.5,
                LatestDeployTime: "2026-12-27T11:00:00+08:00",
                IsDeploySuccess: false,
              },
            ],
          },
        };
      if (url.includes("/api/release/1001/workflow/pipeline/list?limit=20&env=1"))
        return {
          body: {
            List: [
              pipeline({
                id: 501,
                commit: shaB,
                packageId: 11,
                finishedTime: "2026-12-27T03:00:00Z",
              }),
              pipeline({
                id: 502,
                commit: shaA,
                packageId: 10,
                finishedTime: "2026-12-27T02:00:00Z",
              }),
            ],
          },
        };
      return undefined;
    });
    const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
    const input = {
      appkey: "com.acme.svc",
      target: "prod",
      repository: "team/service",
    };
    const live = yield* service.inspectLiveRelease(input);
    if (live.kind !== "live") throw new Error(`unexpected ${live.kind}`);
    expect(live.releaseId).toBe("1001");
    expect(live.inUsePackages).toHaveLength(2);
    expect(live.inUsePackages.map((pkg) => pkg.percentage)).toEqual([50, 50]);
    expect(live.inUsePackages.map((pkg) => pkg.commitSha)).toEqual([shaA, shaB]);
    expect(live.inUsePackages.every((pkg) => pkg.deployConfirmed)).toBe(true);
    expect(live.hasConfirmedDeploySuccess).toBe(true);
    expect(live.latestSuccessfulPipeline?.id).toBe("501");
    expect(live.recentPipelines.map((entry) => entry.id)).toEqual(["501", "502"]);
    expect(
      harness.requests.filter((url) => url.includes("/releases?relation_type=bind")),
    ).toHaveLength(1);

    const cached = yield* service.inspectLiveRelease(input);
    expect(cached).toEqual(live);
    expect(
      harness.requests.filter((url) => url.includes("/releases?relation_type=bind")),
    ).toHaveLength(1);

    yield* service.inspectLiveRelease({ ...input, forceRefresh: true });
    expect(
      harness.requests.filter((url) => url.includes("/releases?relation_type=bind")),
    ).toHaveLength(2);
  }),
);

it.effect("selects a unique bindAppKey when no repository is provided and rejects ambiguity", () =>
  Effect.gen(function* () {
    const harness = makeHarness((url) => {
      if (url.includes("/releases?relation_type=bind"))
        return {
          body: {
            code: 0,
            data: [
              binding({ id: 2001, bindAppKey: "com.acme.svc" }),
              binding({ id: 2002, bindAppKey: "com.acme.other" }),
            ],
          },
        };
      if (url.includes("/ci/release/2001/package/inuse/list?env=prod"))
        return {
          body: {
            list: [
              {
                Id: 1,
                Commit: shaA,
                Percentage: 100,
                IsDeploySuccess: false,
              },
            ],
          },
        };
      if (url.includes("/api/release/2001/workflow/pipeline/list"))
        return {
          body: {
            List: [
              pipeline({ id: 7, commit: shaA, packageId: 1, finishedTime: "2026-12-27T03:00:00Z" }),
            ],
          },
        };
      return undefined;
    });
    const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
    const live = yield* service.inspectLiveRelease({ appkey: "com.acme.svc", target: "prod" });
    expect(live.kind).toBe("live");
    if (live.kind === "live") expect(live.releaseId).toBe("2001");

    const ambiguousHarness = makeHarness((url) =>
      url.includes("/releases?relation_type=bind")
        ? {
            body: {
              code: 0,
              data: [
                binding({ id: 3001, repository: "team/service" }),
                binding({ id: 3002, repository: "team/service" }),
              ],
            },
          }
        : undefined,
    );
    const ambiguousService = yield* PlusRelease.PlusReleaseService.pipe(
      Effect.provide(ambiguousHarness.layer),
    );
    expect(
      yield* ambiguousService.inspectLiveRelease({
        appkey: "com.acme.svc",
        target: "prod",
        repository: "team/service",
      }),
    ).toEqual({ kind: "not_bound" });
    expect(
      ambiguousHarness.requests.every((url) => url.includes("/releases?relation_type=bind")),
    ).toBe(true);
  }),
);

it.effect("treats a non-Plus appkey with no bound releases as not_bound without live calls", () =>
  Effect.gen(function* () {
    const harness = makeHarness((url) =>
      url.includes("/releases?relation_type=bind") ? { body: { code: 0, data: [] } } : undefined,
    );
    const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
    expect(
      yield* service.inspectLiveRelease({
        appkey: "com.acme.nonplus",
        target: "prod",
        repository: "team/service",
      }),
    ).toEqual({ kind: "not_bound" });
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]).toContain("/api/v2/appkeys/com.acme.nonplus/releases");
  }),
);

it.effect("rejects unsupported targets before sending requests", () =>
  Effect.gen(function* () {
    const harness = makeHarness(() => undefined);
    const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
    expect(
      yield* service.inspectLiveRelease({
        appkey: "com.acme.svc",
        target: "canary-unknown",
        repository: "team/service",
      }),
    ).toEqual({ kind: "unsupported_target", target: "canary-unknown" });
    expect(harness.requests).toEqual([]);
  }),
);

it.effect(
  "confirms in-use deploy success through pipeline matches or the package-list fallback",
  () =>
    Effect.gen(function* () {
      const pipelineHarness = makeHarness((url) => {
        if (url.includes("/releases?relation_type=bind"))
          return { body: { code: 0, data: [binding({ id: 4001, repository: "team/service" })] } };
        if (url.includes("/ci/release/4001/package/inuse/list"))
          return {
            body: {
              list: [{ Id: 10, Commit: shaA, Percentage: 100, IsDeploySuccess: false }],
            },
          };
        if (url.includes("/api/release/4001/workflow/pipeline/list"))
          return {
            body: {
              List: [
                pipeline({
                  id: 90,
                  commit: shaA,
                  packageId: 10,
                  finishedTime: "2026-12-27T03:00:00Z",
                }),
              ],
            },
          };
        return undefined;
      });
      const pipelineService = yield* PlusRelease.PlusReleaseService.pipe(
        Effect.provide(pipelineHarness.layer),
      );
      const pipelineLive = yield* pipelineService.inspectLiveRelease({
        appkey: "com.acme.svc",
        target: "prod",
        repository: "team/service",
      });
      if (pipelineLive.kind !== "live") throw new Error("expected live release");
      expect(pipelineLive.inUsePackages[0]?.isDeploySuccess).toBe(false);
      expect(pipelineLive.inUsePackages[0]?.deployConfirmed).toBe(true);
      expect(pipelineLive.hasConfirmedDeploySuccess).toBe(true);
      expect(pipelineHarness.requests.some((url) => url.includes("/package/list"))).toBe(false);

      const fallbackHarness = makeHarness((url) => {
        if (url.includes("/releases?relation_type=bind"))
          return { body: { code: 0, data: [binding({ id: 4002, repository: "team/service" })] } };
        if (url.includes("/ci/release/4002/package/inuse/list"))
          return {
            body: {
              list: [{ Id: 11, Commit: shaB, Percentage: 100, IsDeploySuccess: false }],
            },
          };
        if (url.includes("/api/release/4002/workflow/pipeline/list")) return { body: { List: [] } };
        if (url.includes("/ci/release/4002/package/list"))
          return { body: { list: [{ Id: 11, IsDeploySuccess: true }] } };
        return undefined;
      });
      const fallbackService = yield* PlusRelease.PlusReleaseService.pipe(
        Effect.provide(fallbackHarness.layer),
      );
      const fallbackLive = yield* fallbackService.inspectLiveRelease({
        appkey: "com.acme.svc",
        target: "prod",
        repository: "team/service",
      });
      if (fallbackLive.kind !== "live") throw new Error("expected live release");
      expect(fallbackLive.inUsePackages[0]?.deployConfirmed).toBe(true);
      expect(fallbackLive.hasConfirmedDeploySuccess).toBe(true);
      expect(fallbackHarness.requests.some((url) => url.includes("/package/list?env=prod"))).toBe(
        true,
      );
    }),
);

it.effect(
  "confirms static web releases through the latest successful pipeline when in-use is empty",
  () =>
    Effect.gen(function* () {
      const harness = makeHarness((url) => {
        if (url.includes("/releases?relation_type=bind"))
          return {
            body: {
              code: 0,
              data: [binding({ id: 5001, repository: "team/static", releaseType: "web" })],
            },
          };
        if (url.includes("/ci/release/5001/package/inuse/list")) return { body: { list: [] } };
        if (url.includes("/api/release/5001/workflow/pipeline/list"))
          return {
            body: {
              List: [
                pipeline({
                  id: 601,
                  commit: shaA,
                  finishedTime: "2026-12-26T03:00:00Z",
                }),
                pipeline({
                  id: 602,
                  commit: shaC,
                  finishedTime: "2026-12-27T03:00:00Z",
                }),
                pipeline({
                  id: 603,
                  commit: shaB,
                  finishedTime: "2026-12-27T04:00:00Z",
                  status: "failed",
                }),
              ],
            },
          };
        return undefined;
      });
      const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
      const live = yield* service.inspectLiveRelease({
        appkey: "com.acme.static",
        target: "prod",
        repository: "team/static",
      });
      if (live.kind !== "live") throw new Error(`unexpected ${live.kind}`);
      expect(live.releaseType).toBe("web");
      expect(live.inUsePackages).toEqual([]);
      expect(live.latestSuccessfulPipeline?.id).toBe("602");
      expect(live.latestSuccessfulPipeline?.commitSha).toBe(shaC);
      expect(live.hasConfirmedDeploySuccess).toBe(true);
    }),
);

it.effect("exposes partial rollout percentages without hiding the package list", () =>
  Effect.gen(function* () {
    const harness = makeHarness((url) => {
      if (url.includes("/releases?relation_type=bind"))
        return { body: { code: 0, data: [binding({ id: 6001, repository: "team/service" })] } };
      if (url.includes("/ci/release/6001/package/inuse/list"))
        return {
          body: {
            list: [{ Id: 10, Commit: shaA, Percentage: 33, IsDeploySuccess: false }],
          },
        };
      if (url.includes("/api/release/6001/workflow/pipeline/list"))
        return {
          body: {
            List: [
              pipeline({
                id: 91,
                commit: shaA,
                packageId: 10,
                finishedTime: "2026-12-27T03:00:00Z",
              }),
            ],
          },
        };
      return undefined;
    });
    const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
    const live = yield* service.inspectLiveRelease({
      appkey: "com.acme.svc",
      target: "prod",
      repository: "team/service",
    });
    if (live.kind !== "live") throw new Error("expected live release");
    expect(live.inUsePackages.map((pkg) => pkg.percentage)).toEqual([33]);
    expect(live.inUsePackages[0]?.deployConfirmed).toBe(true);
    expect(live.hasConfirmedDeploySuccess).toBe(true);
  }),
);

it.effect("isolates HTTP failures into typed PlusReleaseError", () =>
  Effect.gen(function* () {
    const harness = makeHarness((url) =>
      url.includes("/releases?relation_type=bind") ? { status: 500, body: "failed" } : undefined,
    );
    const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
    const error = yield* Effect.flip(
      service.inspectLiveRelease({
        appkey: "com.acme.svc",
        target: "prod",
        repository: "team/service",
      }),
    );
    expect(error).toBeInstanceOf(PlusRelease.PlusReleaseError);
    expect(error.reason).toBe("http-failed");
    expect(error.status).toBe(500);
  }),
);

it.effect("rejects Plus HTTP 200 non-zero code envelopes without caching not_bound", () =>
  Effect.gen(function* () {
    const harness = makeHarness((url) =>
      url.includes("/releases?relation_type=bind")
        ? { body: { code: 500, data: null } }
        : undefined,
    );
    const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
    const input = {
      appkey: "com.acme.coded",
      target: "prod",
      repository: "team/service",
      forceRefresh: true,
    } as const;
    const first = yield* Effect.flip(service.inspectLiveRelease(input));
    expect(first).toBeInstanceOf(PlusRelease.PlusReleaseError);
    expect(first.reason).toBe("invalid-response");
    const second = yield* Effect.flip(service.inspectLiveRelease(input));
    expect(second).toBeInstanceOf(PlusRelease.PlusReleaseError);
    expect(second.reason).toBe("invalid-response");
    expect(
      harness.requests.filter((url) => url.includes("/releases?relation_type=bind")),
    ).toHaveLength(2);
  }),
);

it.effect("orders pipelines with non-finite finish times after finite ones", () =>
  Effect.gen(function* () {
    const harness = makeHarness((url) => {
      if (url.includes("/releases?relation_type=bind"))
        return {
          body: {
            code: 0,
            data: [binding({ id: 7001, repository: "team/static", releaseType: "web" })],
          },
        };
      if (url.includes("/ci/release/7001/package/inuse/list")) return { body: { list: [] } };
      if (url.includes("/api/release/7001/workflow/pipeline/list"))
        return {
          body: {
            List: [
              pipeline({
                id: 701,
                commit: shaA,
                finishedTime: "2026-12-26T03:00:00Z",
              }),
              {
                ...pipeline({
                  id: 702,
                  commit: shaB,
                  finishedTime: "2026-12-26T04:00:00Z",
                  status: "running",
                  state: "running",
                  finished: false,
                }),
                FinishedTime: null,
              },
              pipeline({
                id: 703,
                commit: shaC,
                finishedTime: "2026-12-27T03:00:00Z",
              }),
            ],
          },
        };
      return undefined;
    });
    const service = yield* PlusRelease.PlusReleaseService.pipe(Effect.provide(harness.layer));
    const live = yield* service.inspectLiveRelease({
      appkey: "com.acme.static",
      target: "prod",
      repository: "team/static",
    });
    if (live.kind !== "live") throw new Error(`unexpected ${live.kind}`);
    expect(live.latestSuccessfulPipeline?.id).toBe("703");
    expect(live.latestSuccessfulPipeline?.commitSha).toBe(shaC);
  }),
);

it.effect("normalizes PercentageDecimal splits and percentage edge cases", () =>
  Effect.gen(function* () {
    const splitHarness = makeHarness((url) => {
      if (url.includes("/releases?relation_type=bind"))
        return { body: { code: 0, data: [binding({ id: 7101, repository: "team/service" })] } };
      if (url.includes("/ci/release/7101/package/inuse/list"))
        return {
          body: {
            list: [
              { Id: 1, Commit: shaA, Percentage: 33, PercentageDecimal: 0.3333 },
              { Id: 2, Commit: shaB, Percentage: 33, PercentageDecimal: 0.3333 },
              { Id: 3, Commit: shaC, Percentage: 33, PercentageDecimal: 0.3334 },
            ],
          },
        };
      if (url.includes("/api/release/7101/workflow/pipeline/list"))
        return {
          body: {
            List: [
              pipeline({
                id: 801,
                commit: shaA,
                packageId: 1,
                finishedTime: "2026-12-27T03:00:00Z",
              }),
              pipeline({
                id: 802,
                commit: shaB,
                packageId: 2,
                finishedTime: "2026-12-27T03:00:00Z",
              }),
              pipeline({
                id: 803,
                commit: shaC,
                packageId: 3,
                finishedTime: "2026-12-27T03:00:00Z",
              }),
            ],
          },
        };
      return undefined;
    });
    const splitService = yield* PlusRelease.PlusReleaseService.pipe(
      Effect.provide(splitHarness.layer),
    );
    const split = yield* splitService.inspectLiveRelease({
      appkey: "com.acme.svc",
      target: "prod",
      repository: "team/service",
    });
    if (split.kind !== "live") throw new Error(`unexpected ${split.kind}`);
    expect(split.inUsePackages).toHaveLength(3);
    expect(split.inUsePackages[0]?.percentage).toBeCloseTo(33.33, 5);
    expect(split.inUsePackages[1]?.percentage).toBeCloseTo(33.33, 5);
    expect(split.inUsePackages[2]?.percentage).toBeCloseTo(33.34, 5);
    expect(split.inUsePackages.reduce((sum, pkg) => sum + pkg.percentage, 0)).toBeCloseTo(100, 5);
    expect(split.hasConfirmedDeploySuccess).toBe(true);

    const decimalOneHarness = makeHarness((url) => {
      if (url.includes("/releases?relation_type=bind"))
        return { body: { code: 0, data: [binding({ id: 7102, repository: "team/service" })] } };
      if (url.includes("/ci/release/7102/package/inuse/list"))
        return {
          body: {
            list: [{ Id: 4, Commit: shaA, Percentage: 0, PercentageDecimal: 1 }],
          },
        };
      if (url.includes("/api/release/7102/workflow/pipeline/list"))
        return {
          body: {
            List: [
              pipeline({
                id: 804,
                commit: shaA,
                packageId: 4,
                finishedTime: "2026-12-27T03:00:00Z",
              }),
            ],
          },
        };
      return undefined;
    });
    const decimalOneService = yield* PlusRelease.PlusReleaseService.pipe(
      Effect.provide(decimalOneHarness.layer),
    );
    const decimalOne = yield* decimalOneService.inspectLiveRelease({
      appkey: "com.acme.svc",
      target: "prod",
      repository: "team/service",
    });
    if (decimalOne.kind !== "live") throw new Error(`unexpected ${decimalOne.kind}`);
    expect(decimalOne.inUsePackages.map((pkg) => pkg.percentage)).toEqual([100]);
    expect(decimalOne.hasConfirmedDeploySuccess).toBe(true);
  }),
);

it.effect(
  "falls back to a single repository-less binding but rejects a conflicting repository",
  () =>
    Effect.gen(function* () {
      const fallbackHarness = makeHarness((url) => {
        if (url.includes("/releases?relation_type=bind"))
          return { body: { code: 0, data: [binding({ id: 7201 })] } };
        if (url.includes("/ci/release/7201/package/inuse/list"))
          return { body: { list: [{ Id: 5, Commit: shaA, Percentage: 100 }] } };
        if (url.includes("/api/release/7201/workflow/pipeline/list"))
          return {
            body: {
              List: [
                pipeline({
                  id: 805,
                  commit: shaA,
                  packageId: 5,
                  finishedTime: "2026-12-27T03:00:00Z",
                }),
              ],
            },
          };
        return undefined;
      });
      const fallbackService = yield* PlusRelease.PlusReleaseService.pipe(
        Effect.provide(fallbackHarness.layer),
      );
      const fallback = yield* fallbackService.inspectLiveRelease({
        appkey: "com.acme.svc",
        target: "prod",
        repository: "team/service",
      });
      if (fallback.kind !== "live") throw new Error(`unexpected ${fallback.kind}`);
      expect(fallback.releaseId).toBe("7201");

      const conflictHarness = makeHarness((url) =>
        url.includes("/releases?relation_type=bind")
          ? { body: { code: 0, data: [binding({ id: 7202, repository: "team/other" })] } }
          : undefined,
      );
      const conflictService = yield* PlusRelease.PlusReleaseService.pipe(
        Effect.provide(conflictHarness.layer),
      );
      expect(
        yield* conflictService.inspectLiveRelease({
          appkey: "com.acme.svc",
          target: "prod",
          repository: "team/service",
        }),
      ).toEqual({ kind: "not_bound" });
      expect(
        conflictHarness.requests.every((url) => url.includes("/releases?relation_type=bind")),
      ).toBe(true);
    }),
);
