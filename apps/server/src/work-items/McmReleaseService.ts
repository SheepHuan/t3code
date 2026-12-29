import type { DeliveryScope, DeliveryEvidence } from "@t3tools/contracts";
import { isMeituanServiceEnabled } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  makeRecoverMcmAuthentication,
  makeResolveMCodeCommand,
} from "../sourceControl/MCodeRuntime.ts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as MeituanExternalStatusCache from "../persistence/MeituanExternalStatusCache.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";
import {
  canonicalPullRequestKeyFromUrl,
  pullRequestUrlsMatch,
} from "../sourceControl/threadPullRequests.ts";

const Plan = Schema.Struct({
  planStartTime: Schema.optional(Schema.NullOr(Schema.String)),
  planEndTime: Schema.optional(Schema.NullOr(Schema.String)),
  id: Schema.Number,
  status: Schema.Number,
  steps: Schema.Array(
    Schema.Struct({
      status: Schema.Number,
      stepOperation: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            items: Schema.Array(
              Schema.Struct({
                appKey: Schema.String,
                env: Schema.String,
                status: Schema.String,
                repos: Schema.optional(Schema.NullOr(Schema.String)),
                releaseType: Schema.optional(Schema.NullOr(Schema.String)),
                releaseValue: Schema.optional(Schema.NullOr(Schema.String)),
                pipelineId: Schema.optional(
                  Schema.NullOr(Schema.Union([Schema.Number, Schema.String])),
                ),
                pipelineUrl: Schema.optional(Schema.NullOr(Schema.String)),
                prList: Schema.optional(
                  Schema.NullOr(
                    Schema.Array(
                      Schema.Struct({
                        link: Schema.optional(Schema.NullOr(Schema.String)),
                      }),
                    ),
                  ),
                ),
                repoData: Schema.optional(
                  Schema.NullOr(
                    Schema.Struct({
                      repo: Schema.optional(Schema.NullOr(Schema.String)),
                      releaseType: Schema.optional(Schema.NullOr(Schema.String)),
                      value: Schema.optional(Schema.NullOr(Schema.String)),
                    }),
                  ),
                ),
              }),
            ),
          }),
        ),
      ),
    }),
  ),
});

const decodeUnknownJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodePipelinePlanPayload = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ planId: Schema.String })),
);
const decodePlan = Schema.decodeUnknownSync(Plan);
const decodePlanJson = Schema.decodeEffect(Schema.fromJsonString(Plan));
const encodePlanJson = Schema.encodeEffect(Schema.fromJsonString(Plan));

type DecodedPlan = ReturnType<typeof decodePlan>;
type PlanStepOperation = NonNullable<
  NonNullable<DecodedPlan["steps"][number]["stepOperation"]>
>["items"][number];

const ENV_ALIASES: Readonly<Record<string, string>> = {
  production: "prod",
  prd: "prod",
  online: "prod",
  stage: "staging",
  st: "staging",
  testing: "test",
  qa: "test",
  development: "dev",
};

const ENV_RANKS: Readonly<Record<string, number>> = {
  dev: 0,
  test: 1,
  staging: 2,
  prod: 3,
};

const normalizeMcmEnv = (value: string) => {
  const normalized = value.trim().toLowerCase();
  return ENV_ALIASES[normalized] ?? normalized;
};

const mcmEnvMatchesTarget = (operationEnv: string, serviceTarget: string) => {
  const actual = normalizeMcmEnv(operationEnv);
  const expected = normalizeMcmEnv(serviceTarget);
  if (actual === expected) return true;
  const actualRank = ENV_RANKS[actual];
  const expectedRank = ENV_RANKS[expected];
  return actualRank !== undefined && expectedRank !== undefined && actualRank >= expectedRank;
};

const mcmListEnv = (target: string): string | null => {
  const normalized = normalizeMcmEnv(target);
  const rank = ENV_RANKS[normalized];
  if (rank === undefined) return null;
  const envs = Object.entries(ENV_RANKS)
    .filter(([, envRank]) => envRank >= rank)
    .sort((left, right) => left[1] - right[1])
    .map(([env]) => env);
  return envs.length > 0 ? envs.join(",") : null;
};

const normalizeMcmRepository = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replace(/^git\.sankuai\.com\//u, "")
    .replace(/^scm\//u, "")
    .replace(/\.git$/u, "")
    .trim();

const firstNonEmpty = (primary?: string | null, fallback?: string | null) => {
  const first = primary?.trim() ?? "";
  return first.length > 0 ? first : (fallback?.trim() ?? "");
};

const DEFAULT_MCM_RELEASE_BRANCHES = new Set(["master", "main"]);

const isDefaultMcmReleaseBranch = (value: string) =>
  DEFAULT_MCM_RELEASE_BRANCHES.has(
    value
      .trim()
      .toLowerCase()
      .replace(/^(?:refs\/heads\/|origin\/)/u, ""),
  );

const mcmOperationMatchesBranchRelease = (
  operation: PlanStepOperation,
  service: DeliveryScope["changedServices"][number],
  options?: { readonly defaultBranchOnly?: boolean },
) => {
  const releaseType = firstNonEmpty(
    operation.releaseType,
    operation.repoData?.releaseType,
  ).toUpperCase();
  if (releaseType !== "BRANCH") return false;
  const releaseValue = firstNonEmpty(operation.releaseValue, operation.repoData?.value);
  if (releaseValue.length === 0) return false;
  if (options?.defaultBranchOnly === true && !isDefaultMcmReleaseBranch(releaseValue)) return false;
  const rawRepos = firstNonEmpty(operation.repos, operation.repoData?.repo);
  const operationRepos = new Set(
    rawRepos
      .split(",")
      .map(normalizeMcmRepository)
      .filter((repo) => repo.length > 0),
  );
  const serviceRepository = canonicalPullRequestKeyFromUrl(service.revision)?.repository;
  const normalizedServiceRepository =
    serviceRepository === undefined ? "" : normalizeMcmRepository(serviceRepository);
  return normalizedServiceRepository.length > 0 && operationRepos.has(normalizedServiceRepository);
};

const mcmOperationMatchesRevision = (
  operation: PlanStepOperation,
  service: DeliveryScope["changedServices"][number],
) => {
  const prLinks = (operation.prList ?? [])
    .map((pr) => (pr.link ?? "").trim())
    .filter((link) => link.length > 0);
  if (prLinks.length > 0)
    return (
      prLinks.some((link) => pullRequestUrlsMatch(link, service.revision)) ||
      mcmOperationMatchesBranchRelease(operation, service, { defaultBranchOnly: true })
    );
  return mcmOperationMatchesBranchRelease(operation, service);
};

const isTerminalMcmPlanStatus = (status: number) => status === 8 || status === 4 || status === 7;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const mcmOperationPipelineId = (operation: PlanStepOperation): string | null => {
  if (operation.pipelineId !== undefined && operation.pipelineId !== null) {
    const text = String(operation.pipelineId).trim();
    if (text.length > 0) return text;
  }
  const url = operation.pipelineUrl?.trim() ?? "";
  if (url.length === 0) return null;
  const match = /gray-job-detail-plus\/([^/?#]+)/u.exec(url);
  return match?.[1]?.trim() || null;
};

const mcmOperationMatchesService = (
  operation: PlanStepOperation,
  service: DeliveryScope["changedServices"][number],
) =>
  operation.appKey === service.appkey &&
  mcmEnvMatchesTarget(operation.env, service.target) &&
  operation.status === "SUCCEED" &&
  mcmOperationMatchesRevision(operation, service);

const readDecodedMcmCoverage = (
  plan: DecodedPlan,
  services: DeliveryScope["changedServices"],
): DeliveryEvidence["releases"] => {
  if (plan.status !== 8) return [];
  return services.flatMap((service) => {
    for (const step of plan.steps) {
      if (step.status !== 3) continue;
      for (const operation of step.stepOperation?.items ?? []) {
        if (!mcmOperationMatchesService(operation, service)) continue;
        const pipelineId = mcmOperationPipelineId(operation);
        return [
          {
            ...service,
            planId: String(plan.id),
            completed: true,
            verificationSource: "direct_mcm" as const,
            ...(pipelineId === null ? {} : { pipelineId }),
          },
        ];
      }
    }
    return [];
  });
};

export function readMcmCoverage(
  input: unknown,
  services: DeliveryScope["changedServices"],
): DeliveryEvidence["releases"] {
  return readDecodedMcmCoverage(decodePlan(input), services);
}

export class McmReleaseError extends Schema.TaggedError<
  McmReleaseError,
  { readonly brand: unique symbol }
>()("McmReleaseError", {
  reason: Schema.Literals([
    "disabled",
    "invalid-plan",
    "unauthenticated",
    "forbidden",
    "not-found",
    "timeout",
    "truncated-output",
    "command-failed",
    "invalid-response",
    "unavailable",
  ]),
  exitCode: Schema.optional(Schema.Number),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "MCM queries require the Meituan requirements integration.";
      case "invalid-plan":
        return "Invalid MCM plan identifier.";
      case "unauthenticated":
        return "MCM authentication expired or is unavailable. Sign in with Meituan OIDC in Settings → Meituan integration.";
      case "forbidden":
        return "MCM denied access to this plan. Check the account's permissions.";
      case "not-found":
        return "The MCM plan was not found. Check the plan identifier.";
      case "timeout":
        return "The MCM plan query timed out. Check the server's connection.";
      case "truncated-output":
        return "The MCM plan response exceeded the output limit.";
      case "invalid-response":
        return "MCM returned an invalid plan response.";
      case "command-failed":
        return `The MCM command failed${this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`}.`;
      case "unavailable":
        return "Could not run the MCM plan query on this server.";
    }
  }
}
const isMcmReleaseError = Schema.is(McmReleaseError);

function classifyMcmCommandFailure(result: {
  readonly timedOut: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderr: string;
}): McmReleaseError["reason"] {
  if (result.timedOut) return "timeout";
  if (result.stdoutTruncated) return "truncated-output";
  if (
    /auth.*expired|not authenticated|unauthorized|no token|token.*(?:invalid|expired)|\b401\b/iu.test(
      result.stderr,
    )
  )
    return "unauthenticated";
  if (/permission denied|forbidden|access denied|\b403\b/iu.test(result.stderr)) return "forbidden";
  if (/not found|does not exist|\b404\b/iu.test(result.stderr)) return "not-found";
  return "command-failed";
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const extractPlanListArray = (value: unknown, depth = 0): ReadonlyArray<unknown> => {
  if (Array.isArray(value)) return value;
  if (depth > 3) return [];
  const record = asRecord(value);
  if (record === null) return [];
  for (const key of [
    "list",
    "List",
    "items",
    "Items",
    "records",
    "Records",
    "plans",
    "Plans",
    "data",
    "Data",
    "result",
    "Result",
  ]) {
    if (!(key in record)) continue;
    const found = extractPlanListArray(record[key], depth + 1);
    if (found.length > 0) return found;
  }
  return [];
};

const extractPlanItemEnvs = (record: Record<string, unknown>): ReadonlyArray<string> => {
  const raw =
    record.env ?? record.envs ?? record.environments ?? record.Env ?? record.Envs ?? undefined;
  if (typeof raw === "string") {
    return raw
      .split(/[,;]/u)
      .map((value) => value.trim())
      .filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim())
      .filter(Boolean);
  }
  return [];
};

const extractPlanItemId = (record: Record<string, unknown>): string => {
  for (const key of ["id", "planId", "Id", "PlanId"]) {
    const raw = record[key];
    if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) return String(raw);
    if (typeof raw === "string" && /^[1-9]\d*$/u.test(raw.trim())) return raw.trim();
  }
  return "";
};

const mcmPlanMatchesPipeline = (
  plan: DecodedPlan,
  input: { readonly appkey: string; readonly target: string; readonly pipelineId: string },
): boolean => {
  if (plan.status !== 8) return false;
  const expectedPipelineId = input.pipelineId.trim();
  const urlPattern = new RegExp(
    `gray-job-detail-plus/${escapeRegExp(expectedPipelineId)}(?:[/?#]|$)`,
    "u",
  );
  for (const step of plan.steps) {
    if (step.status !== 3) continue;
    for (const operation of step.stepOperation?.items ?? []) {
      if (operation.appKey !== input.appkey) continue;
      if (!mcmEnvMatchesTarget(operation.env, input.target)) continue;
      if (operation.status !== "SUCCEED") continue;
      if (
        operation.pipelineId !== undefined &&
        operation.pipelineId !== null &&
        String(operation.pipelineId).trim() === expectedPipelineId
      )
        return true;
      const url = operation.pipelineUrl?.trim() ?? "";
      if (url.length > 0 && urlPattern.test(url)) return true;
    }
  }
  return false;
};

export interface McmPlanInspection {
  readonly planId: string;
  readonly status: number;
  readonly draft?: {
    readonly start: string;
    readonly end: string;
    readonly services: readonly {
      readonly appkey: string;
      readonly target: string;
      readonly prs: readonly string[];
    }[];
  };
  readonly cancelled: boolean;
  readonly releases: DeliveryEvidence["releases"];
}

export class McmReleaseService extends Context.Service<
  McmReleaseService,
  {
    readonly read: (
      planId: string,
      services: DeliveryScope["changedServices"],
      options?: { readonly forceRefresh?: boolean },
    ) => Effect.Effect<DeliveryEvidence["releases"], McmReleaseError>;
    readonly inspect?: (
      planId: string,
      services: DeliveryScope["changedServices"],
      options?: { readonly forceRefresh?: boolean },
    ) => Effect.Effect<McmPlanInspection, McmReleaseError>;
    readonly findPlanByPipelineId?: (input: {
      readonly appkey: string;
      readonly target: string;
      readonly pipelineId: string;
      readonly forceRefresh?: boolean;
    }) => Effect.Effect<string | null, never>;
  }
>()("t3/work-items/McmReleaseService") {}

export const layer = Layer.effect(
  McmReleaseService,
  Effect.gen(function* () {
    const runner = yield* ProcessRunner.ProcessRunner;
    const settings = yield* Settings.ServerSettingsService;
    const meituanCache = yield* Effect.serviceOption(
      MeituanExternalStatusCache.MeituanExternalStatusCache,
    );
    const resolveMCodeCommand = yield* makeResolveMCodeCommand;
    const recoverMcmAuthentication = yield* makeRecoverMcmAuthentication;
    const cwd = yield* HostProcess.WorkingDirectory;

    const runMcm = Effect.fn("McmReleaseService.runMcm")(function* (
      args: ReadonlyArray<string>,
      operation: string,
    ) {
      const input = {
        operation,
        cwd,
        command: "mcm",
        args,
        timeout: "30 seconds" as const,
      };
      const invocation = yield* resolveMCodeCommand(input);
      const result = yield* runner
        .run({ ...input, ...invocation })
        .pipe(Effect.flatMap((value) => recoverMcmAuthentication(input, value)));
      if (result.code !== 0 || result.timedOut || result.stdoutTruncated)
        return yield* new McmReleaseError({
          reason: classifyMcmCommandFailure(result),
          ...(result.code === null ? {} : { exitCode: result.code }),
          cause: new Error("MCM command returned an unsuccessful result."),
        });
      return result.stdout;
    });

    const readPlanDetail = Effect.fn("McmReleaseService.readPlanDetail")(function* (
      planId: string,
      options?: { readonly forceRefresh?: boolean },
    ) {
      const canonicalKey = MeituanExternalStatusCache.meituanMcmPlanCacheKey(planId);
      if (options?.forceRefresh !== true && Option.isSome(meituanCache)) {
        const cached = yield* meituanCache.value.get({
          service: "requirements",
          kind: "mcm_plan",
          canonicalKey,
          ttlMs: MeituanExternalStatusCache.MEITUAN_MCM_NON_TERMINAL_TTL_MS,
        });
        if (Option.isSome(cached)) {
          const decoded = yield* decodePlanJson(cached.value.payloadJson).pipe(Effect.option);
          if (Option.isSome(decoded)) return decoded.value;
        }
      }
      const stdout = yield* runMcm(
        ["plan", "detail", planId, "--format", "json"],
        "McmReleaseService.read",
      );
      const plan = yield* decodePlanJson(stdout).pipe(
        Effect.mapError((cause) => new McmReleaseError({ reason: "invalid-response", cause })),
      );
      if (Option.isSome(meituanCache)) {
        const payload = yield* encodePlanJson(plan).pipe(Effect.option);
        if (Option.isSome(payload)) {
          yield* meituanCache.value.put({
            service: "requirements",
            kind: "mcm_plan",
            canonicalKey,
            state: String(plan.status),
            isTerminal: isTerminalMcmPlanStatus(plan.status),
            payloadJson: payload.value,
          });
        }
      }
      return plan;
    });

    const mapError = (cause: unknown) =>
      isMcmReleaseError(cause) ? cause : new McmReleaseError({ reason: "unavailable", cause });

    const ensureEnabled = Effect.fnUntraced(function* () {
      const currentSettings = yield* settings.getSettings.pipe(
        Effect.mapError((cause) => new McmReleaseError({ reason: "unavailable", cause })),
      );
      if (!isMeituanServiceEnabled(currentSettings, "requirements"))
        return yield* new McmReleaseError({
          reason: "disabled",
          cause: new Error("Meituan integration is disabled on this environment."),
        });
    });

    const validatePlanId = Effect.fnUntraced(function* (planId: string) {
      if (!/^[1-9]\d*$/.test(planId))
        return yield* new McmReleaseError({
          reason: "invalid-plan",
          cause: new Error("Invalid MCM plan identifier"),
        });
    });

    const read = Effect.fn("McmReleaseService.read")(function* (
      planId: string,
      services: DeliveryScope["changedServices"],
      options?: { readonly forceRefresh?: boolean },
    ) {
      yield* ensureEnabled();
      yield* validatePlanId(planId);
      const plan = yield* readPlanDetail(planId, options);
      return readDecodedMcmCoverage(plan, services);
    }, Effect.mapError(mapError));

    const inspect = Effect.fn("McmReleaseService.inspect")(function* (
      planId: string,
      services: DeliveryScope["changedServices"],
      options?: { readonly forceRefresh?: boolean },
    ) {
      yield* ensureEnabled();
      yield* validatePlanId(planId);
      const plan = yield* readPlanDetail(planId, options);
      return {
        planId: String(plan.id),
        status: plan.status,
        ...(plan.status === 9 && plan.planStartTime && plan.planEndTime
          ? {
              draft: {
                start: plan.planStartTime,
                end: plan.planEndTime,
                services: plan.steps.flatMap((step) =>
                  (step.stepOperation?.items ?? []).map((item) => ({
                    appkey: item.appKey,
                    target: normalizeMcmEnv(item.env),
                    prs: (item.prList ?? []).flatMap((pr) => (pr.link ? [pr.link] : [])),
                  })),
                ),
              },
            }
          : {}),
        cancelled: plan.status === 4,
        releases: readDecodedMcmCoverage(plan, services),
      };
    }, Effect.mapError(mapError));

    const findPlanByPipelineId = Effect.fn("McmReleaseService.findPlanByPipelineId")(
      function* (input: {
        readonly appkey: string;
        readonly target: string;
        readonly pipelineId: string;
        readonly forceRefresh?: boolean;
      }): Effect.fn.Return<string | null, never> {
        const enabled = yield* ensureEnabled().pipe(
          Effect.as(true),
          Effect.catch((error) =>
            error.reason === "disabled"
              ? Effect.succeed(false)
              : Effect.logWarning("delivery.mcm-pipeline-plan-lookup-skipped", {
                  appkey: input.appkey,
                  target: input.target,
                  pipelineId: input.pipelineId,
                  cause: error,
                }).pipe(Effect.as(false)),
          ),
        );
        if (!enabled) return null;
        const pipelineId = input.pipelineId.trim();
        if (pipelineId.length === 0) return null;
        const cacheKey = MeituanExternalStatusCache.meituanMcmPipelinePlanCacheKey({
          appkey: input.appkey,
          target: input.target,
          pipelineId,
        });
        if (input.forceRefresh !== true && Option.isSome(meituanCache)) {
          const cached = yield* meituanCache.value.get({
            service: "requirements",
            kind: "mcm_pipeline_plan",
            canonicalKey: cacheKey,
            ttlMs: MeituanExternalStatusCache.MEITUAN_MCM_NON_TERMINAL_TTL_MS,
          });
          if (Option.isSome(cached) && /^[1-9]\d*$/u.test(cached.value.state.trim())) {
            return cached.value.state.trim();
          }
        }
        const listEnv = mcmListEnv(input.target);
        const outcome = yield* Effect.gen(function* () {
          const stdout = yield* runMcm(
            [
              "plan",
              "list",
              "--app-key",
              input.appkey,
              ...(listEnv === null ? [] : ["--env", listEnv]),
              "--status",
              "SUCCEED",
              "--page",
              "1",
              "--page-size",
              "20",
              "--format",
              "json",
            ],
            "McmReleaseService.findPlanByPipelineId",
          );
          const parsed = yield* decodeUnknownJson(stdout).pipe(
            Effect.mapError((cause) => new McmReleaseError({ reason: "invalid-response", cause })),
          );
          const candidates: Array<string> = [];
          for (const raw of extractPlanListArray(parsed)) {
            const record = asRecord(raw);
            if (record === null) continue;
            const planId = extractPlanItemId(record);
            if (planId.length === 0) continue;
            const envs = extractPlanItemEnvs(record);
            if (envs.length > 0 && !envs.some((env) => mcmEnvMatchesTarget(env, input.target)))
              continue;
            if (!candidates.includes(planId)) candidates.push(planId);
            if (candidates.length >= 5) break;
          }
          for (const planId of candidates) {
            const plan = yield* readPlanDetail(planId, {
              forceRefresh: input.forceRefresh === true,
            }).pipe(Effect.option);
            if (Option.isNone(plan)) continue;
            if (
              !mcmPlanMatchesPipeline(plan.value, {
                appkey: input.appkey,
                target: input.target,
                pipelineId,
              })
            )
              continue;
            const matchedPlanId = String(plan.value.id);
            if (Option.isSome(meituanCache)) {
              yield* meituanCache.value.put({
                service: "requirements",
                kind: "mcm_pipeline_plan",
                canonicalKey: cacheKey,
                state: matchedPlanId,
                isTerminal: true,
                payloadJson: yield* encodePipelinePlanPayload({ planId: matchedPlanId }).pipe(
                  Effect.mapError((cause) => new McmReleaseError({ reason: "unavailable", cause })),
                ),
              });
            }
            return matchedPlanId;
          }
          return null;
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("delivery.mcm-pipeline-plan-lookup-failed", {
                appkey: input.appkey,
                target: input.target,
                pipelineId,
                cause,
              }).pipe(Effect.as(null)),
          ),
          Effect.orDie,
        );
        return outcome;
      },
    );

    return { read, inspect, findPlanByPipelineId };
  }),
);
