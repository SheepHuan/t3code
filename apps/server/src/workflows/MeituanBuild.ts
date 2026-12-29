import { isMeituanServiceEnabled, PositiveInt, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizeMergeCommitSha } from "@t3tools/source-control-meituan/shared/gitAnchor";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as MeituanOidc from "../meituan/MeituanOidcService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";

// @ee/build-cli 1.0.9 can start interactive login and replay POSTs on auth errors.
// Use its API directly so only the workflow owns a build attempt.
const api = "https://catpaw-deploy-api.sankuai.com/api/v1/skill";
const audience = "82ff66857d";
const decodeLogin = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      clientId: Schema.Literal(audience),
      environment: Schema.Literal("production"),
      expiresAt: Schema.Number,
      ssoTokens: Schema.Struct({ access_token: TrimmedNonEmptyString }),
    }),
  ),
);
const envelope = HttpClientResponse.schemaBodyJson(
  Schema.Struct({ code: Schema.Number, data: Schema.optional(Schema.Unknown) }),
);
const Template = Schema.Struct({ name: Schema.String, env: Schema.String });
const Releases = Schema.Struct({
  releases: Schema.Array(
    Schema.Struct({
      id: PositiveInt,
      name: TrimmedNonEmptyString,
      repository: Schema.String,
      build_templates: Schema.NullOr(
        Schema.Array(Schema.Struct({ id: PositiveInt, ...Template.fields })),
      ),
    }),
  ),
});
const JobFields = {
  job_detail_url: Schema.optional(Schema.String),
  JobDetailUrl: Schema.optional(Schema.String),
  jobDetailUrl: Schema.optional(Schema.String),
};
const JobId = Schema.String.check(Schema.isPattern(/^[\w-]{1,128}$/u));
const isJobId = Schema.is(JobId);
const Receipt = Schema.Struct({
  ...JobFields,
  job_id: Schema.optional(JobId),
  JobId: Schema.optional(JobId),
  jobId: Schema.optional(JobId),
  Id: Schema.optional(JobId),
  id: Schema.optional(JobId),
});
const Detail = Schema.Struct({
  ...JobFields,
  Id: JobId,
  Status: Schema.String,
  Build: Schema.optional(
    Schema.NullOr(Schema.Struct({ Commit: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});

class MeituanBuildError extends Schema.TaggedError<MeituanBuildError>()("MeituanBuildError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.reason;
  }
}

const jobUrl = (job: typeof Receipt.Type) => {
  const url = job.job_detail_url ?? job.JobDetailUrl ?? job.jobDetailUrl;
  return url && /^https?:\/\/[\w.-]+\.sankuai\.com\//iu.test(url) ? url : null;
};

const remote = (repository: string) => `ssh://git@git.sankuai.com/${repository}.git`;
const validRepository = /^[\w~][\w.~-]*\/\w[\w.-]*$/u;
const fullSha = /^(?:[\da-f]{40}|[\da-f]{64})$/iu;
const tagOrder = new Intl.Collator("en", { numeric: true, ignorePunctuation: true });

function releaseTag(refs: string, mergeCommitSha: string) {
  const commits = new Map<string, string>();
  for (const line of refs.split(/\r?\n/u)) {
    const [, sha, name, peeled] =
      /^([\da-fA-F]+)\s+refs\/tags\/(release-v(?:\d+\.\d+\.\d+|\d{8}(?:[.-]\d+)?))(\^\{\})?$/u.exec(
        line,
      ) ?? [];
    if (name && sha && (peeled || !commits.has(name))) commits.set(name, sha.toLowerCase());
  }
  let latest: string | null = null;
  for (const [name, sha] of commits) {
    if (sha === mergeCommitSha.toLowerCase() && (!latest || tagOrder.compare(name, latest) > 0))
      latest = name;
  }
  return latest;
}

interface Version {
  readonly repository: string;
  readonly mergeCommitSha: string;
}

export const buildSession = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const storagePath = path.join(home, ".config", "build-cli", "sso-token.json");
  const session = yield* MeituanOidc.makeMeituanOidcService({ clientId: audience, storagePath });
  return session.refreshRootSession;
});

const decodeSession = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      access_token: TrimmedNonEmptyString,
      modified_at: Schema.Number,
    }),
  ),
);

export const makeMeituanBuild = Effect.fn("MeituanBuild.make")(function* (
  refresh: Effect.Effect<boolean>,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  const oidc = yield* MeituanOidc.MeituanOidcService;
  const settings = yield* Settings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;

  const ensureEnabled = Effect.fn("MeituanBuild.ensureEnabled")(function* () {
    const current = yield* settings.getSettings;
    if (
      !isMeituanServiceEnabled(current, "sourceControl") ||
      !isMeituanServiceEnabled(current, "requirements")
    )
      return yield* new MeituanBuildError({ reason: "请启用美团代码和需求集成。" });
  });

  const authenticate = Effect.fn("MeituanBuild.authenticate")(function* () {
    yield* ensureEnabled();
    const exchanged = yield* oidc.tokenExchange(audience);
    if (exchanged) return exchanged;
    const login = yield* fs
      .readFileString(path.join(home, ".config", "build-cli", "config.json"))
      .pipe(
        Effect.flatMap(decodeLogin),
        Effect.orElseSucceed(() => null),
      );
    const now = yield* Clock.currentTimeMillis;
    if (login && login.expiresAt > now / 1000 + 300) return login.ssoTokens.access_token;
    if (login) {
      // The CLI stores the SDK session separately. A PR can wait longer than its access token.
      const readSession = fs
        .readFileString(path.join(home, ".config", "build-cli", "sso-token.json"))
        .pipe(
          Effect.flatMap(decodeSession),
          Effect.orElseSucceed(() => null),
        );
      const cached = yield* readSession;
      if (
        cached &&
        cached.modified_at > now - 30 * 60_000 &&
        cached.access_token !== login.ssoTokens.access_token
      )
        return cached.access_token;
      if (cached && (yield* refresh)) {
        const renewed = yield* readSession;
        if (renewed) return renewed.access_token;
      }
    }
    return yield* new MeituanBuildError({
      reason: "请在执行环境重新登录美团 OIDC 或运行 build-cli login。",
    });
  });

  const request = Effect.fn("MeituanBuild.request")(function* <A, I>(
    token: string,
    input: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, I>,
  ) {
    const { code, data } = yield* http.execute(HttpClientRequest.bearerToken(input, token)).pipe(
      Effect.flatMap(
        HttpClientResponse.matchStatus({
          "2xx": envelope,
          orElse: (response) => Effect.succeed({ code: response.status, data: null }),
        }),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("30 seconds"),
      Effect.mapError(
        (cause) => new MeituanBuildError({ reason: "DevTools Build 请求失败。", cause }),
      ),
    );
    if (code === 401 || code === 1401) {
      yield* oidc.invalidateAudience(audience);
      return yield* new MeituanBuildError({ reason: "DevTools Build 登录已失效，请重新授权。" });
    }
    if (code === 403)
      return yield* new MeituanBuildError({
        reason: "当前账号没有执行此 DevTools Build 操作的权限。",
      });
    if (code !== 0)
      return yield* new MeituanBuildError({ reason: `DevTools Build 操作失败，错误码 ${code}。` });
    return yield* Schema.decodeUnknownEffect(schema)(data).pipe(
      Effect.mapError(
        (cause) => new MeituanBuildError({ reason: "DevTools Build 返回了无效数据。", cause }),
      ),
    );
  });

  const search = Effect.fn("MeituanBuild.search")(function* (repository: string) {
    if (!validRepository.test(repository))
      return yield* new MeituanBuildError({ reason: "美团仓库名称无效。" });
    const token = yield* authenticate();
    const url = remote(repository);
    const { releases } = yield* request(
      token,
      HttpClientRequest.get(`${api}/release/search?repository_url=${encodeURIComponent(url)}`),
      Releases,
    );
    return { token, releases: releases.filter((release) => release.repository === url) };
  });

  const listReleases = Effect.fn("MeituanBuild.listReleases")(function* (
    repository: string,
  ): Effect.fn.Return<readonly string[], Error> {
    const { releases } = yield* search(repository);
    return releases.map((release) => release.name);
  });

  const resolveTag = Effect.fn("MeituanBuild.resolveTag")(function* ({
    repository,
    mergeCommitSha,
  }: Version): Effect.fn.Return<string | null, Error> {
    yield* ensureEnabled();
    if (!validRepository.test(repository) || !fullSha.test(mergeCommitSha))
      return yield* new MeituanBuildError({ reason: "仓库或合并提交号无效。" });
    const result = yield* runner.run({
      command: "git",
      args: ["ls-remote", "--tags", "--", remote(repository), "refs/tags/release-v*"],
      cwd: home,
      env: { GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" },
      timeout: "30 seconds",
    });
    if (result.code !== 0 || result.timedOut || result.stdoutTruncated || result.stdoutInvalidUtf8)
      return yield* new MeituanBuildError({ reason: "无法读取美团仓库的远端 Tag。" });
    return releaseTag(result.stdout, mergeCommitSha);
  });

  const submit = Effect.fn("MeituanBuild.submit")(function* <R = never>(
    input: Version & {
      readonly release: string;
      readonly ref: { readonly kind: "master" } | { readonly kind: "tag"; readonly name: string };
      readonly packageName: string;
    },
    beforePost: Effect.Effect<void, Error, R> = Effect.void,
  ): Effect.fn.Return<{ jobId: string; url: string | null }, Error, R> {
    if (!fullSha.test(input.mergeCommitSha) || !/^[\w.-]+$/u.test(input.packageName))
      return yield* new MeituanBuildError({ reason: "合并提交号或构建包名无效。" });
    const { token, releases } = yield* search(input.repository);
    const matches = releases.filter((release) => release.name === input.release);
    const [release] = matches;
    if (!release || matches.length !== 1)
      return yield* new MeituanBuildError({ reason: "该仓库没有唯一匹配的发布项。" });
    const templates = release.build_templates?.filter((item) => item.name === "prod") ?? [];
    const [template] = templates;
    if (templates.length !== 1 || template?.env !== "prod")
      return yield* new MeituanBuildError({ reason: "该发布项没有唯一匹配的 prod 模板。" });
    const detail = yield* request(
      token,
      HttpClientRequest.get(`${api}/release/${release.id}/build_template/${template.id}`),
      Template,
    );
    if (detail.name !== "prod" || detail.env !== "prod")
      return yield* new MeituanBuildError({ reason: "prod 模板名称或环境已变更。" });
    const { ref } = input;
    if (ref.kind === "tag" && (yield* resolveTag(input)) !== ref.name)
      return yield* new MeituanBuildError({ reason: "远端发布 Tag 已变更，已停止构建。" });
    yield* beforePost;
    const receipt = yield* request(
      token,
      HttpClientRequest.post(`${api}/build`).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          release: release.name,
          build_template: "prod",
          package_name: input.packageName,
          branch: ref.kind === "master" ? "master" : "",
          tag: ref.kind === "tag" ? ref.name : "",
          commit: "",
        }),
      ),
      Receipt,
    );
    const jobId = receipt.job_id ?? receipt.JobId ?? receipt.jobId ?? receipt.Id ?? receipt.id;
    if (!jobId)
      return yield* new MeituanBuildError({ reason: "未收到任务 ID，请按包名核对构建结果。" });
    return { jobId, url: jobUrl(receipt) };
  });

  const status = Effect.fn("MeituanBuild.status")(function* (jobId: string): Effect.fn.Return<
    {
      state: "running" | "success" | "failure";
      commitSha: string | null;
      url: string | null;
    },
    Error
  > {
    if (!isJobId(jobId)) return yield* new MeituanBuildError({ reason: "构建任务 ID 无效。" });
    const token = yield* authenticate();
    const job = yield* request(
      token,
      HttpClientRequest.get(`${api}/release/0/job/${jobId}/detail`),
      Detail,
    );
    if (job.Id !== jobId)
      return yield* new MeituanBuildError({ reason: "返回的构建任务 ID 不匹配。" });
    const status = job.Status.toLowerCase();
    const state =
      status === "success"
        ? "success"
        : ["failed", "failure", "cancelled", "canceled", "timeout"].includes(status)
          ? "failure"
          : "running";
    return { state, commitSha: normalizeMergeCommitSha(job.Build?.Commit), url: jobUrl(job) };
  });

  return { listReleases, resolveTag, submit, status };
});
