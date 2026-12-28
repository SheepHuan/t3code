import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ExitCode } from "effect/process/ChildProcessSpawner";
import { TestClock } from "effect/testing";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProcessRunner } from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";
import { layer, McmReleaseError, McmReleaseService, readMcmCoverage } from "./McmReleaseService.ts";

const makeCacheHarness = (
  respond: (input: { readonly count: number; readonly planId: string }) => unknown,
) => {
  const calls: ReadonlyArray<string>[] = [];
  const sqlite = SqlitePersistence.layerMemory;
  const settings = Settings.ServerSettingsService.layerTest({
    meituanIntegrationEnabled: true,
    meituanRequirementsEnabled: true,
  });
  const cache = MeituanExternalStatusCache.layer.pipe(
    Layer.provide(sqlite),
    Layer.provide(settings),
  );
  const testLayer = layer.pipe(
    Layer.provide([
      NodeServices.layer,
      Layer.succeed(HostProcess.Environment, { PATH: "" }),
      settings,
      cache,
      Layer.succeed(ProcessRunner, {
        run: ({ args }) =>
          Effect.sync(() => {
            calls.push(args);
            const payload = respond({ count: calls.length, planId: args[2] ?? "" });
            return {
              code: ExitCode(0),
              stdout: typeof payload === "string" ? payload : JSON.stringify(payload),
              stderr: "",
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      }),
    ]),
  );
  return { calls, layer: testLayer };
};

it.effect("refreshes expired MCM authentication before verifying release coverage", () =>
  Effect.gen(function* () {
    const calls: ReadonlyArray<string>[] = [];
    const testLayer = layer.pipe(
      Layer.provide([
        NodeServices.layer,
        Layer.succeed(HostProcess.Environment, { PATH: "" }),
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            meituanIntegrationEnabled: true,
            meituanRequirementsEnabled: true,
          }),
        }),
        Layer.succeed(ProcessRunner, {
          run: ({ args }) =>
            Effect.sync(() => {
              calls.push(args);
              return {
                code: ExitCode(calls.length === 1 ? 1 : 0),
                stdout: calls.length === 3 ? JSON.stringify({ id: 123, status: 8, steps: [] }) : "",
                stderr: calls.length === 1 ? "认证失败 (401)" : "",
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      ]),
    );
    const service = yield* McmReleaseService.pipe(Effect.provide(testLayer));
    expect(yield* service.read("123", [])).toEqual([]);
    expect(calls).toEqual([
      ["plan", "detail", "123", "--format", "json"],
      ["refresh"],
      ["plan", "detail", "123", "--format", "json"],
    ]);
  }).pipe(Effect.scoped),
);

it.effect.each([
  {
    stderr: "\u001b[32mLoading...\u001b[0m\r\nauth expired token=private-value",
    reason: "unauthenticated",
  },
  { stderr: "Loading...\rError: permission denied secret=private-value", reason: "forbidden" },
  { stderr: "Loading...\nError: plan not found", reason: "not-found" },
  { stderr: "Unexpected failure token=private-value", reason: "command-failed" },
  { stderr: "", reason: "timeout", timedOut: true },
] as const)("classifies $reason without persisting spinner or sensitive output", (input) =>
  Effect.gen(function* () {
    const service = yield* McmReleaseService;
    const error = yield* service.read("123", []).pipe(Effect.flip);
    expect(error).toBeInstanceOf(McmReleaseError);
    expect(error.reason).toBe(input.reason);
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain("MCM");
    expect(error.message).not.toContain("private-value");
    expect(error.message).not.toContain("Loading");
  }).pipe(
    Effect.provide(
      layer.pipe(
        Layer.provide([
          NodeServices.layer,
          Layer.succeed(HostProcess.Environment, { PATH: "" }),
          Layer.mock(Settings.ServerSettingsService)({
            getSettings: Effect.succeed({
              ...DEFAULT_SERVER_SETTINGS,
              meituanIntegrationEnabled: true,
              meituanRequirementsEnabled: true,
            }),
          }),
          Layer.succeed(ProcessRunner, {
            run: () =>
              Effect.succeed({
                stdout: "",
                stderr: input.stderr,
                code: ExitCode(1),
                timedOut: "timedOut" in input && input.timedOut,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              }),
          }),
        ]),
      ),
    ),
  ),
);

it("requires successful operations matching the service, target and delivery PR", () => {
  const service = {
    appkey: "acme.api",
    target: "prod",
    revision: "https://github.com/acme/app/pull/1",
  };
  const operation = {
    appKey: service.appkey,
    env: "prod",
    status: "SUCCEED",
    releaseValue: "main",
    prList: [{ link: service.revision }],
  };
  const plan = (op: object) => ({
    id: 123,
    status: 8,
    steps: [{ status: 3, stepOperation: { items: [op] } }],
  });
  expect(readMcmCoverage(plan(operation), [service])).toEqual([
    { ...service, planId: "123", completed: true, verificationSource: "direct_mcm" },
  ]);
  for (const patch of [
    { status: "FAILED" },
    { env: "test" },
    { prList: [{ link: "https://github.com/acme/app/pull/2" }] },
  ]) {
    expect(readMcmCoverage(plan({ ...operation, ...patch }), [service])).toEqual([]);
  }
  expect(readMcmCoverage({ id: 123, status: 8, steps: [] }, [service])).toEqual([]);
});

it("matches branch releases and rejects non-branch or mismatched operations", () => {
  const service = {
    appkey: "acme.api",
    target: "prod",
    revision: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/22/overview",
  };
  const planWith = (operation: object) => ({
    id: 123,
    status: 8,
    steps: [{ status: 3, stepOperation: { items: [operation] } }],
  });
  const covered = [
    { ...service, planId: "123", completed: true, verificationSource: "direct_mcm" },
  ];
  const branchOperation = {
    appKey: service.appkey,
    env: "prod",
    status: "SUCCEED",
    prList: [],
    releaseType: "BRANCH",
    releaseValue: "feature/login",
    repos: "git.sankuai.com/scm/SA/Web.git",
  };
  expect(readMcmCoverage(planWith(branchOperation), [service])).toEqual(covered);
  expect(
    readMcmCoverage(planWith({ ...branchOperation, repos: "git.sankuai.com/scm/SA/Other" }), [
      service,
    ]),
  ).toEqual([]);
  expect(
    readMcmCoverage(planWith({ ...branchOperation, releaseType: "LION", repos: "SA/Web" }), [
      service,
    ]),
  ).toEqual([]);
  expect(readMcmCoverage(planWith({ ...branchOperation, releaseValue: " " }), [service])).toEqual(
    [],
  );
  expect(
    readMcmCoverage(
      planWith({
        ...branchOperation,
        prList: [{ link: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/23/overview" }],
      }),
      [service],
    ),
  ).toEqual([]);
  expect(
    readMcmCoverage(
      planWith({
        appKey: service.appkey,
        env: "prod",
        status: "SUCCEED",
        prList: null,
        repoData: {
          repo: "scm/SA/Web",
          releaseType: "branch",
          value: "feature/login",
        },
      }),
      [service],
    ),
  ).toEqual(covered);
  expect(
    readMcmCoverage(
      planWith({
        appKey: service.appkey,
        env: "prod",
        status: "SUCCEED",
        prList: null,
        repos: "",
        releaseType: "",
        releaseValue: "",
        repoData: {
          repo: "scm/SA/Web",
          releaseType: "branch",
          value: "feature/login",
        },
      }),
      [service],
    ),
  ).toEqual(covered);
});

it("normalizes PR URLs and matches environments directionally", () => {
  const service = {
    appkey: "acme.api",
    target: "prod",
    revision: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/22/overview",
  };
  const planWith = (env: string) => ({
    id: 123,
    status: 8,
    steps: [
      {
        status: 3,
        stepOperation: {
          items: [
            {
              appKey: service.appkey,
              env,
              status: "SUCCEED",
              prList: [{ link: `${service.revision}?codeArea=mcode` }],
            },
          ],
        },
      },
    ],
  });
  const expectCovered = (env: string, target: string, expected: boolean) => {
    expect(readMcmCoverage(planWith(env), [{ ...service, target }])).toEqual(
      expected
        ? [{ ...service, target, planId: "123", completed: true, verificationSource: "direct_mcm" }]
        : [],
    );
  };
  expectCovered("prod", "prod", true);
  for (const target of ["production", "prd", "online", "staging", "test", "dev", "PROD"]) {
    expectCovered("prod", target, true);
  }
  expectCovered("production", "prod", true);
  expectCovered("test", "prod", false);
  expectCovered("test", "production", false);
  expectCovered("testing", "production", false);
  expectCovered("stage", "staging", true);
  expectCovered("qa", "test", true);
  expectCovered("development", "dev", true);
  expectCovered("Custom", "custom", true);
  expectCovered("custom", "other", false);
});

it.effect("caches terminal MCM plans across days without calling the CLI again", () => {
  const statusByPlan: Readonly<Record<string, number>> = { "1": 8, "2": 4, "4": 7 };
  const { calls, layer: testLayer } = makeCacheHarness(({ planId }) => ({
    id: Number(planId),
    status: statusByPlan[planId] ?? 1,
    steps: [],
  }));
  return Effect.gen(function* () {
    const service = yield* McmReleaseService;
    for (const planId of ["1", "2", "4"]) {
      expect(yield* service.read(planId, [])).toEqual([]);
    }
    expect(calls).toHaveLength(3);
    yield* TestClock.adjust("10 days");
    for (const planId of ["1", "2", "4"]) {
      expect(yield* service.read(planId, [])).toEqual([]);
    }
    expect(calls).toHaveLength(3);
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect(
  "expires non-terminal MCM cache after 45 seconds, bypasses it on forceRefresh, and reuses the plan across services",
  () => {
    let status = 1;
    const serviceSpec = {
      appkey: "acme.api",
      target: "prod",
      revision: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/22/overview",
    };
    const { calls, layer: testLayer } = makeCacheHarness(() => ({
      id: 123,
      status,
      steps: [
        {
          status: 3,
          stepOperation: {
            items: [
              {
                appKey: serviceSpec.appkey,
                env: "prod",
                status: "SUCCEED",
                prList: [{ link: serviceSpec.revision }],
              },
            ],
          },
        },
      ],
    }));
    return Effect.gen(function* () {
      const service = yield* McmReleaseService;
      expect(yield* service.read("123", [serviceSpec])).toEqual([]);
      expect(calls).toHaveLength(1);
      yield* TestClock.adjust("44 seconds");
      expect(
        yield* service.read("123", [{ ...serviceSpec, appkey: "acme.other", target: "test" }]),
      ).toEqual([]);
      expect(calls).toHaveLength(1);
      yield* TestClock.adjust("1 second");
      expect(yield* service.read("123", [serviceSpec])).toEqual([]);
      expect(calls).toHaveLength(2);
      status = 8;
      expect(yield* service.read("123", [serviceSpec], { forceRefresh: true })).toEqual([
        { ...serviceSpec, planId: "123", completed: true, verificationSource: "direct_mcm" },
      ]);
      expect(calls).toHaveLength(3);
      yield* TestClock.adjust("10 days");
      expect(yield* service.read("123", [serviceSpec])).toEqual([
        { ...serviceSpec, planId: "123", completed: true, verificationSource: "direct_mcm" },
      ]);
      expect(calls).toHaveLength(3);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  },
);

it("matches default-branch MCM releases when prList misses the delivery PR", () => {
  const service = {
    appkey: "acme.api",
    target: "prod",
    revision: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/192/overview",
  };
  const planWith = (operation: object) => ({
    id: 123,
    status: 8,
    steps: [{ status: 3, stepOperation: { items: [operation] } }],
  });
  const covered = [
    { ...service, planId: "123", completed: true, verificationSource: "direct_mcm" },
  ];
  const baseOperation = {
    appKey: service.appkey,
    env: "prod",
    status: "SUCCEED",
    prList: [{ link: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/191/overview" }],
    releaseType: "BRANCH",
    releaseValue: "master",
    repos: "git.sankuai.com/scm/SA/Web.git",
  };
  for (const releaseValue of ["master", "main", "refs/heads/master", "origin/main", " MAIN "]) {
    expect(readMcmCoverage(planWith({ ...baseOperation, releaseValue }), [service])).toEqual(
      covered,
    );
  }
  expect(
    readMcmCoverage(
      planWith({
        appKey: service.appkey,
        env: "prod",
        status: "SUCCEED",
        prList: [{ link: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/191/overview" }],
        repoData: { repo: "scm/SA/Web", releaseType: "branch", value: "main" },
      }),
      [service],
    ),
  ).toEqual(covered);

  for (const patch of [
    { releaseValue: "feature/login" },
    { releaseType: "TAG" },
    { releaseType: "LION" },
    { repos: "git.sankuai.com/scm/SA/Other.git" },
    { status: "FAILED" },
    { status: "RUNNING" },
  ]) {
    expect(readMcmCoverage(planWith({ ...baseOperation, ...patch }), [service])).toEqual([]);
  }
  expect(
    readMcmCoverage(
      planWith({
        appKey: service.appkey,
        env: "prod",
        status: "SUCCEED",
        prList: [{ link: "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/191/overview" }],
        repoData: { repo: "scm/SA/Web", releaseType: "tag", value: "v1.0.0" },
      }),
      [service],
    ),
  ).toEqual([]);
  expect(
    readMcmCoverage(
      {
        id: 123,
        status: 7,
        steps: [{ status: 3, stepOperation: { items: [baseOperation] } }],
      },
      [service],
    ),
  ).toEqual([]);
  expect(
    readMcmCoverage(
      {
        id: 123,
        status: 8,
        steps: [{ status: 2, stepOperation: { items: [baseOperation] } }],
      },
      [service],
    ),
  ).toEqual([]);
});

const makeDetailedHarness = (
  respond: (args: ReadonlyArray<string>) => {
    readonly code?: number;
    readonly stdout?: string;
    readonly stderr?: string;
  },
  settingsOverride: Partial<typeof DEFAULT_SERVER_SETTINGS> = {},
) => {
  const calls: Array<ReadonlyArray<string>> = [];
  const sqlite = SqlitePersistence.layerMemory;
  const settings = Settings.ServerSettingsService.layerTest({
    meituanIntegrationEnabled: true,
    meituanRequirementsEnabled: true,
    ...settingsOverride,
  });
  const cache = MeituanExternalStatusCache.layer.pipe(
    Layer.provide(sqlite),
    Layer.provide(settings),
  );
  const testLayer = layer.pipe(
    Layer.provide([
      NodeServices.layer,
      Layer.succeed(HostProcess.Environment, { PATH: "" }),
      settings,
      cache,
      Layer.succeed(ProcessRunner, {
        run: ({ args }) =>
          Effect.sync(() => {
            calls.push(args);
            const response = respond(args);
            return {
              code: ExitCode(response.code ?? 0),
              stdout: response.stdout ?? "",
              stderr: response.stderr ?? "",
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      }),
    ]),
  );
  return { calls, layer: testLayer };
};

const planDetail = (input: {
  readonly id: number;
  readonly status?: number;
  readonly operations?: ReadonlyArray<object>;
}) => ({
  id: input.id,
  status: input.status ?? 8,
  steps:
    input.operations === undefined
      ? []
      : [{ status: 3, stepOperation: { items: input.operations } }],
});

it.effect("inspect reports cancelled plans and extracts pipeline IDs from operations", () => {
  const prUrl = "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/22/overview";
  const serviceSpec = { appkey: "acme.api", target: "prod", revision: prUrl };
  const operation = (pipelinePatch: object) => ({
    appKey: serviceSpec.appkey,
    env: "prod",
    status: "SUCCEED",
    prList: [{ link: prUrl }],
    ...pipelinePatch,
  });
  const { layer: testLayer } = makeDetailedHarness((args) => {
    const planId = args[2];
    if (planId === "123")
      return {
        stdout: JSON.stringify(
          planDetail({
            id: 123,
            operations: [operation({ pipelineId: 4567, pipelineUrl: null })],
          }),
        ),
      };
    if (planId === "124")
      return { stdout: JSON.stringify(planDetail({ id: 124, status: 4, operations: [] })) };
    if (planId === "125")
      return {
        stdout: JSON.stringify(
          planDetail({
            id: 125,
            operations: [
              operation({
                pipelineId: null,
                pipelineUrl: "https://plus.sankuai.com/gray-job-detail-plus/7788?env=prod",
              }),
            ],
          }),
        ),
      };
    return { code: 1, stderr: "not found" };
  });
  return Effect.gen(function* () {
    const service = yield* McmReleaseService;
    const active = yield* service.inspect!("123", [serviceSpec]);
    expect(active).toEqual({
      planId: "123",
      status: 8,
      cancelled: false,
      releases: [
        {
          ...serviceSpec,
          planId: "123",
          completed: true,
          verificationSource: "direct_mcm",
          pipelineId: "4567",
        },
      ],
    });
    const cancelled = yield* service.inspect!("124", [serviceSpec]);
    expect(cancelled).toEqual({
      planId: "124",
      status: 4,
      cancelled: true,
      releases: [],
    });
    const fromUrl = yield* service.inspect!("125", [serviceSpec]);
    expect(fromUrl.releases[0]?.pipelineId).toBe("7788");
    expect(fromUrl.releases[0]?.verificationSource).toBe("direct_mcm");
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("finds a superseding MCM plan by pipeline ID and caches the match", () => {
  const { calls, layer: testLayer } = makeDetailedHarness((args) => {
    if (args[0] === "plan" && args[1] === "list")
      return {
        stdout: JSON.stringify({
          list: [
            { id: 1139669, env: ["prod"] },
            { id: 1139670, env: ["test"] },
            { id: 1139671, env: ["prod"] },
          ],
        }),
      };
    if (args[0] === "plan" && args[1] === "detail") {
      const planId = args[2];
      if (planId === "1139669")
        return {
          stdout: JSON.stringify(
            planDetail({
              id: 1139669,
              operations: [
                {
                  appKey: "com.acme.svc",
                  env: "prod",
                  status: "SUCCEED",
                  pipelineId: 111,
                },
              ],
            }),
          ),
        };
      if (planId === "1139671")
        return {
          stdout: JSON.stringify(
            planDetail({
              id: 1139671,
              operations: [
                {
                  appKey: "com.acme.svc",
                  env: "prod",
                  status: "SUCCEED",
                  pipelineUrl: "https://plus.sankuai.com/gray-job-detail-plus/998877?env=prod",
                },
              ],
            }),
          ),
        };
    }
    return { code: 1, stderr: "unexpected mcm command" };
  });
  return Effect.gen(function* () {
    const service = yield* McmReleaseService;
    const input = {
      appkey: "com.acme.svc",
      target: "prod",
      pipelineId: "998877",
    };
    expect(yield* service.findPlanByPipelineId!(input)).toBe("1139671");
    expect(calls[0]).toEqual([
      "plan",
      "list",
      "--app-key",
      "com.acme.svc",
      "--env",
      "prod",
      "--status",
      "SUCCEED",
      "--page",
      "1",
      "--page-size",
      "20",
      "--format",
      "json",
    ]);
    expect(calls.some((args) => args[2] === "1139669")).toBe(true);
    expect(calls.some((args) => args[2] === "1139670")).toBe(false);
    expect(calls.some((args) => args[2] === "1139671")).toBe(true);
    const callCount = calls.length;

    expect(yield* service.findPlanByPipelineId!(input)).toBe("1139671");
    expect(calls).toHaveLength(callCount);

    expect(yield* service.findPlanByPipelineId!({ ...input, pipelineId: "000000" })).toBeNull();
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("returns null when the MCM pipeline lookup fails", () => {
  const { layer: testLayer } = makeDetailedHarness(() => ({
    code: 1,
    stderr: "command failed",
  }));
  return Effect.gen(function* () {
    const service = yield* McmReleaseService;
    expect(
      yield* service.findPlanByPipelineId!({
        appkey: "com.acme.svc",
        target: "prod",
        pipelineId: "998877",
      }),
    ).toBeNull();
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("findPlanByPipelineId returns null without CLI calls when MCM is disabled", () => {
  const { calls, layer: testLayer } = makeDetailedHarness(
    () => ({ code: 1, stderr: "unexpected mcm command" }),
    { meituanRequirementsEnabled: false },
  );
  return Effect.gen(function* () {
    const service = yield* McmReleaseService;
    expect(
      yield* service.findPlanByPipelineId!({
        appkey: "com.acme.svc",
        target: "prod",
        pipelineId: "998877",
      }),
    ).toBeNull();
    expect(calls).toEqual([]);
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("lists MCM plans with lowercase env filters and omits --env for unknown targets", () => {
  const { calls, layer: testLayer } = makeDetailedHarness((args) =>
    args[0] === "plan" && args[1] === "list"
      ? { stdout: JSON.stringify({ list: [] }) }
      : { code: 1, stderr: "unexpected mcm command" },
  );
  return Effect.gen(function* () {
    const service = yield* McmReleaseService;
    expect(
      yield* service.findPlanByPipelineId!({
        appkey: "com.acme.svc",
        target: "staging",
        pipelineId: "998877",
      }),
    ).toBeNull();
    expect(calls[0]).toContain("staging,prod");
    expect(calls[0]?.[calls[0]!.indexOf("--env") + 1]).toBe("staging,prod");

    expect(
      yield* service.findPlanByPipelineId!({
        appkey: "com.acme.svc",
        target: "custom-env",
        pipelineId: "998877",
      }),
    ).toBeNull();
    expect(calls[1]).not.toContain("--env");
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});

it.effect("rejects cached MCM plans that are not completed when matching pipelines", () => {
  let detailCalls = 0;
  const { layer: testLayer } = makeDetailedHarness((args) => {
    if (args[0] === "plan" && args[1] === "list")
      return { stdout: JSON.stringify({ list: [{ id: 7001, env: ["prod"] }] }) };
    if (args[0] === "plan" && args[1] === "detail") {
      detailCalls += 1;
      return {
        stdout: JSON.stringify(
          planDetail({
            id: 7001,
            status: 7,
            operations: [
              {
                appKey: "com.acme.svc",
                env: "prod",
                status: "SUCCEED",
                pipelineId: "998877",
              },
            ],
          }),
        ),
      };
    }
    return { code: 1, stderr: "unexpected mcm command" };
  });
  return Effect.gen(function* () {
    const service = yield* McmReleaseService;
    const input = { appkey: "com.acme.svc", target: "prod", pipelineId: "998877" };
    expect(yield* service.findPlanByPipelineId!(input)).toBeNull();
    expect(detailCalls).toBe(1);
    expect(yield* service.findPlanByPipelineId!(input)).toBeNull();
    expect(detailCalls).toBe(1);
  }).pipe(Effect.provide(testLayer), Effect.scoped);
});
