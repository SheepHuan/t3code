import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ExitCode } from "effect/process/ChildProcessSpawner";

import * as MeituanOidc from "../meituan/MeituanOidcService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Settings from "../serverSettings.ts";
import { makeMeituanBuild } from "./MeituanBuild.ts";

const remote = "ssh://git@git.sankuai.com/team/service.git";
const merge = { repository: "team/service", mergeCommitSha: "a".repeat(40) };
const old = "b".repeat(40);
const template = { id: 8, name: "prod", env: "prod" };
const release = { id: 5, name: "service", repository: remote, build_templates: [template] };
const master = {
  ...merge,
  release: release.name,
  packageName: "pr-42",
  ref: { kind: "master" },
} as const;
const jobUrl = "https://catpaw-deploy.sankuai.com/job/job-1";

const harness = Effect.fn("MeituanBuild.test")(function* (
  options: {
    readonly refs?: () => string;
    readonly releases?: readonly (typeof release)[];
    readonly detail?: typeof template;
    readonly submission?: Response;
    readonly job?: () => unknown;
    readonly loginExpiry?: number;
  } = {},
) {
  const posts: unknown[] = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      expect(request.headers.authorization).toBe(
        options.loginExpiry === undefined ? "Bearer oidc" : "Bearer cli",
      );
      const respond = (body: unknown) => HttpClientResponse.fromWeb(request, Response.json(body));
      if (request.method === "POST") {
        expect(url.pathname).toBe("/api/v1/skill/build");
        if (request.body._tag !== "Uint8Array") throw new Error("Missing JSON body");
        posts.push(JSON.parse(new TextDecoder().decode(request.body.body)));
        return options.submission
          ? HttpClientResponse.fromWeb(request, options.submission.clone())
          : respond({ code: 0, data: { job_id: "job-1", job_detail_url: jobUrl } });
      }
      if (url.pathname === "/api/v1/skill/release/search") {
        expect(url.searchParams.get("repository_url")).toBe(remote);
        return respond({ code: 0, data: { releases: options.releases ?? [release] } });
      }
      if (url.pathname === "/api/v1/skill/release/5/build_template/8")
        return respond({ code: 0, data: options.detail ?? template });
      if (url.pathname === "/api/v1/skill/release/0/job/job-1/detail")
        return respond({ code: 0, data: options.job?.() });
      throw new Error("Unexpected Build request");
    }),
  );
  const oidc = yield* MeituanOidc.MeituanOidcService;
  const adapter = yield* makeMeituanBuild(Effect.succeed(false)).pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.provideService(MeituanOidc.MeituanOidcService, {
      ...oidc,
      tokenExchange: () => Effect.succeed(options.loginExpiry === undefined ? "oidc" : null),
    }),
    Effect.provideService(HostProcess.HomeDirectory, "/home/runner"),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readFileString: () =>
          Effect.succeed(
            JSON.stringify({
              clientId: "82ff66857d",
              environment: "production",
              expiresAt: options.loginExpiry,
              ssoTokens: { access_token: "cli" },
            }),
          ),
      }),
    ),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: ({ command, args, cwd }) =>
        Effect.sync(() => {
          expect(command).toBe("git");
          expect(args).toContain(remote);
          expect(cwd).toBe("/home/runner");
          return {
            code: ExitCode(0),
            stdout: options.refs?.() ?? "",
            stderr: "",
            timedOut: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }),
    }),
    Effect.provide([
      Settings.ServerSettingsService.layerTest({ meituanIntegrationEnabled: true }),
      Path.layer,
    ]),
  );
  return { ...adapter, posts };
});

it.effect(
  "uses the highest numeric release pointing at the merge after peeling annotated tags",
  () =>
    Effect.gen(function* () {
      let rows = [
        `${merge.mergeCommitSha}\trefs/tags/release-v1.9.9`,
        `${old}\trefs/tags/release-v1.10.0`,
        `${merge.mergeCommitSha}\trefs/tags/release-v1.10.0^{}`,
        `${merge.mergeCommitSha}\trefs/tags/release-v2.0.0`,
        `${old}\trefs/tags/release-v2.0.0^{}`,
        `${merge.mergeCommitSha}\trefs/tags/release-v5.0.0-rc`,
      ];
      const build = yield* harness({ refs: () => rows.join("\n") });
      expect(yield* build.resolveTag(merge)).toBe("release-v1.10.0");
      rows = ["20261228", "20261228-10", "20261228.2"].map(
        (version) => `${merge.mergeCommitSha}\trefs/tags/release-v${version}`,
      );
      const name = yield* build.resolveTag(merge);
      expect(name).toBe("release-v20261228-10");
      rows = [`${old}\trefs/tags/${name}`];
      expect(yield* build.resolveTag(merge)).toBeNull();
      yield* Effect.flip(build.submit({ ...master, ref: { kind: "tag", name: name! } }));
      expect(build.posts).toHaveLength(0);
    }),
);

it.effect(
  "rejects foreign releases, ambiguous templates and template changes before submission",
  () =>
    Effect.gen(function* () {
      const other = yield* harness({
        releases: [{ ...release, repository: remote.replace("team", "fork") }],
      });
      expect(yield* other.listReleases(merge.repository)).toEqual([]);
      const ambiguous = yield* harness({
        releases: [{ ...release, build_templates: [template, { ...template, id: 9 }] }],
      });
      const changed = yield* harness({ detail: { ...template, env: "test" } });
      for (const build of [other, ambiguous, changed]) {
        yield* Effect.flip(build.submit(master));
        expect(build.posts).toHaveLength(0);
      }
    }),
);

it.effect("submits only the verified tag and reads the actual checkout from the job", () =>
  Effect.gen(function* () {
    const name = "release-v1.0.0";
    let job = { Id: "job-1", Status: "Pending", Build: null as { Commit: string } | null };
    const build = yield* harness({
      refs: () => `${merge.mergeCommitSha}\trefs/tags/${name}`,
      job: () => job,
    });
    expect(yield* build.submit({ ...master, ref: { kind: "tag", name } })).toEqual({
      jobId: "job-1",
      url: jobUrl,
    });
    expect(build.posts).toEqual([
      {
        release: "service",
        build_template: "prod",
        package_name: "pr-42",
        branch: "",
        tag: name,
        commit: "",
      },
    ]);
    expect(yield* build.status("job-1")).toMatchObject({ state: "running", commitSha: null });
    job = { Id: "job-1", Status: "Success", Build: { Commit: old } };
    expect(yield* build.status("job-1")).toMatchObject({ state: "success", commitSha: old });
    job.Status = "Cancelled";
    expect((yield* build.status("job-1")).state).toBe("failure");
    job.Id = "job-2";
    yield* Effect.flip(build.status("job-1"));
  }),
);

it.effect("never replays a master submission on rejected auth or starts interactive login", () =>
  Effect.gen(function* () {
    const expired = yield* harness({ loginExpiry: 0 });
    yield* Effect.flip(expired.submit(master));
    expect(expired.posts).toEqual([]);
    for (const submission of [
      Response.json({ code: 1401, msg: "unsafe body" }),
      new Response("unsafe body", { status: 401 }),
    ]) {
      const build = yield* harness({ loginExpiry: 3600, submission });
      const error = yield* Effect.flip(build.submit(master));
      expect(error.message).toContain("重新授权");
      expect(error.message).not.toContain("unsafe body");
      expect(build.posts).toEqual([
        expect.objectContaining({ branch: "master", tag: "", commit: "" }),
      ]);
    }
  }),
);
