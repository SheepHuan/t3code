import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { GitCommandError, VcsProcessExitError } from "@t3tools/contracts";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as MCodeCli from "./MCodeCli.ts";
import * as Provider from "./MCodePullRequestProvider.ts";
import { pullRequest, repositoryRef } from "./mcodeFixtures.ts";
import { changeRequest, checksFromJson, mergeCommitShaOf, mergedAtOf } from "./mcodeJson.ts";

const layerFor = (run: SourceControlHost.SourceControlHost["Service"]["process"]["run"]) =>
  MCodeCli.layer.pipe(Layer.provide(TestHost.layer({ process: { run } })));

describe("Meituan pull requests", () => {
  it.effect.each([
    { stderr: "error: HTTP 401 Unauthorized", expected: "expired" },
    {
      stderr: "error: all tokens are invalid or expired. Run code-cli auth login",
      expected: "unverified",
    },
  ])("preserves the authentication signal from $stderr", ({ stderr, expected }) =>
    Effect.gen(function* () {
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) =>
            Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 1,
                detail: "Authentication failed.",
                failureKind: input.classifyFailure?.(stderr) ?? "command-failed",
              }),
            ),
          ),
        ),
      );
      expect(yield* Effect.flip(provider.getViewer(repositoryRef))).toMatchObject({
        reason: "unauthenticated",
        meituanSignIn: expected,
      });
    }),
  );

  it.effect.each([false, true])(
    "adds MIS reviewers with an explicit failure warning (failure: %s)",
    (fails) =>
      Effect.gen(function* () {
        const writes: ReadonlyArray<string>[] = [];
        const provider = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) => {
              writes.push(input.args);
              return fails
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      exitCode: 1,
                      detail: "Reviewer not found",
                      failureKind: "not-found",
                    }),
                  )
                : Effect.succeed(TestHost.processOutput(""));
            }),
          ),
        );
        expect(provider.capabilities.reviewers).toMatchObject({
          request: true,
          listCandidates: true,
          remove: false,
        });
        const result = yield* provider
          .setReviewerRequest({
            ...repositoryRef,
            reviewers: [
              { id: "liugang59", kind: "user" },
              { id: "zhangsan", kind: "user" },
            ],
            requested: true,
          })
          .pipe(Effect.result);
        if (fails) {
          expect(Result.isFailure(result) && result.failure.detail).toBe(
            "Some reviewers may already have been added. Check the reviewer list before retrying.",
          );
        } else {
          expect(Result.isSuccess(result)).toBe(true);
        }
        expect(writes).toEqual([
          [
            "pr",
            "-R",
            "team/service",
            "add-reviewer",
            "22",
            "--reviewer",
            "liugang59",
            "--reviewer",
            "zhangsan",
          ],
        ]);
      }),
  );

  it.effect("lists repository defaults without selecting them or querying branch candidates", () =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<string>[] = [];
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) => {
            calls.push(input.args);
            const response = input.args.includes("view")
              ? { ...pullRequest, reviewers: [] }
              : [
                  { mis: "reviewer", name: "Reviewer" },
                  { mis: "AUTHOR", name: "Author" },
                ];
            return Effect.succeed(TestHost.processOutput(JSON.stringify(response)));
          }),
        ),
      );
      expect(yield* provider.listReviewerCandidates(repositoryRef)).toEqual({
        candidates: [
          {
            id: "reviewer",
            login: "reviewer",
            name: "Reviewer",
            kind: "user",
            avatarUrl: null,
            isRequested: false,
          },
        ],
        truncated: false,
      });
      expect(calls).toEqual([
        ["pr", "-R", "team/service", "view", "22", "--json"],
        ["repo", "-R", "team/service", "reviewers", "--json"],
      ]);
    }),
  );

  it.effect.each(["[]", "not json"])(
    "falls back to the signed-in account's latest other PR when defaults are unavailable: %s",
    (defaults) =>
      Effect.gen(function* () {
        const calls: ReadonlyArray<string>[] = [];
        const provider = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) => {
              calls.push(input.args);
              if (input.args.includes("auth"))
                return Effect.succeed(
                  TestHost.processOutput("Logged in to http://git.sankuai.com as author"),
                );
              if (input.args.includes("reviewers"))
                return Effect.succeed(TestHost.processOutput(defaults));
              const response = input.args.includes("view")
                ? pullRequest
                : [
                    pullRequest,
                    {
                      ...pullRequest,
                      id: 21,
                      state: "MERGED",
                      reviewers: [
                        ...pullRequest.reviewers,
                        { mis: "other", name: "Other", approved: true },
                      ],
                    },
                  ];
              return Effect.succeed(TestHost.processOutput(JSON.stringify(response)));
            }),
          ),
        );
        const result = yield* provider.listReviewerCandidates(repositoryRef);
        expect(result.candidates).toMatchObject([
          { login: "reviewer", isRequested: true },
          { login: "other", isRequested: false },
        ]);
        expect(calls.at(-1)).toEqual([
          "pr",
          "-R",
          "team/service",
          "list",
          "--author",
          "author",
          "--state",
          "all",
          "--order",
          "DESC",
          "--order-by",
          "id",
          "--limit",
          "2",
          "--json",
        ]);
      }),
  );

  it.effect.each([
    { reviewers: [{ id: "reviewer", kind: "user" as const }], requested: false },
    { reviewers: [{ id: "team", kind: "team" as const }], requested: true },
    { reviewers: [{ id: "--json", kind: "user" as const }], requested: true },
  ])("rejects unsupported reviewer changes before running the CLI: %j", (change) =>
    Effect.gen(function* () {
      const provider = yield* Provider.make.pipe(
        Effect.provide(layerFor(() => Effect.die("Unexpected command"))),
      );
      const result = yield* provider
        .setReviewerRequest({ ...repositoryRef, ...change })
        .pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
    }),
  );

  it("does not treat cached offline authentication as verified", () => {
    expect(
      MCodeCli.parseMCodeAuth(
        TestHost.processOutput("", {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stderr: "error: fetch failed",
        }),
      ).status,
    ).toBe("unknown");
    expect(
      MCodeCli.parseMCodeAuth(
        TestHost.processOutput("", {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stderr: "error: no token found. Run code-cli auth login",
        }),
      ).status,
    ).toBe("unauthenticated");
    expect(
      MCodeCli.parseMCodeAuth(
        TestHost.processOutput("Logged in to http://git.sankuai.com as user (via CLI, offline)"),
      ).status,
    ).toBe("unknown");
    expect(
      MCodeCli.parseMCodeAuth(
        TestHost.processOutput("Logged in to http://git.sankuai.com as user (via CLI)"),
      ).status,
    ).toBe("authenticated");
  });

  it("keeps unrecognized checks pending and maps the actual CLI check format", () => {
    const checks = checksFromJson({
      statusChecks: [
        { name: "Build", state: "SUCCESS", description: "done", link: "https://ci.example/build" },
      ],
      mergeChecks: [{ name: "Approval", state: "UNRECOGNIZED", description: "", link: "" }],
    });
    expect(checks.map((check) => check.status)).toEqual(["success", "pending"]);
    expect(checksFromJson({ statusChecks: [], mergeChecks: [] })).toEqual([]);
  });

  it.effect.each(["approve", "request-changes"] as const)(
    "blocks self %s at execution",
    (verdict) =>
      Effect.gen(function* () {
        const writes: ReadonlyArray<string>[] = [];
        const provider = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) => {
              if (input.args[0] === "auth")
                return Effect.succeed(
                  TestHost.processOutput(
                    "Logged in to https://git.sankuai.com as AUTHOR (via CLI)",
                  ),
                );
              if (input.args.includes("view"))
                return Effect.succeed(TestHost.processOutput(JSON.stringify(pullRequest)));
              writes.push(input.args);
              return Effect.succeed(TestHost.processOutput(""));
            }),
          ),
        );
        const result = yield* provider
          .submitReview({ ...repositoryRef, verdict, body: "Review", comments: [] })
          .pipe(Effect.result);
        expect(Result.isFailure(result) && result.failure.detail).toContain("own pull requests");
        expect(writes).toEqual([]);
      }),
  );

  it.effect("uses CLI review flags for another author's PR", () =>
    Effect.gen(function* () {
      const writes: ReadonlyArray<string>[] = [];
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) => {
            if (input.args[0] === "auth")
              return Effect.succeed(
                TestHost.processOutput(
                  "Logged in to https://git.sankuai.com as reviewer (via CLI)",
                ),
              );
            if (input.args.includes("view"))
              return Effect.succeed(TestHost.processOutput(JSON.stringify(pullRequest)));
            writes.push(input.args);
            return Effect.succeed(TestHost.processOutput(""));
          }),
        ),
      );
      yield* provider.submitReview({
        ...repositoryRef,
        verdict: "approve",
        body: "",
        comments: [],
      });
      expect(writes).toEqual([["pr", "-R", "team/service", "review", "22", "--approve"]]);
    }),
  );

  it.effect("uses assignment IDs for resolution and refuses AI comment IDs", () =>
    Effect.gen(function* () {
      const writes: ReadonlyArray<string>[] = [];
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) => {
            writes.push(input.args);
            return Effect.succeed(TestHost.processOutput(""));
          }),
        ),
      );
      yield* provider.setThreadResolution({
        ...repositoryRef,
        threadId: "human:123",
        resolved: true,
      });
      const result = yield* provider
        .setThreadResolution({ ...repositoryRef, threadId: "ai:123", resolved: true })
        .pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
      expect(writes).toEqual([["pr", "-R", "team/service", "resolve", "22", "123"]]);
    }),
  );

  it.effect("rejects other hosts before sending a command", () =>
    Effect.gen(function* () {
      const provider = yield* Provider.make.pipe(
        Effect.provide(layerFor(() => Effect.die("Unexpected command"))),
      );
      const result = yield* provider
        .comment({ ...repositoryRef, host: "github.com", body: "text" })
        .pipe(Effect.result);
      expect(Result.isFailure(result)).toBe(true);
    }),
  );

  it.effect("keeps partial check failures pending even when the returned checks pass", () =>
    Effect.gen(function* () {
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) => {
            if (input.args.includes("view"))
              return Effect.succeed(TestHost.processOutput(JSON.stringify(pullRequest)));
            expect(input.args).toContain("--verbose");
            return Effect.succeed(
              TestHost.processOutput(
                JSON.stringify({
                  statusChecks: [{ name: "Build", state: "SUCCESS", description: "", link: "" }],
                  mergeChecks: [],
                }),
                { stderr: "[DEBUG] merge-status request failed: unavailable\n" },
              ),
            );
          }),
        ),
      );
      const result = yield* provider.getChangeRequestChecks!(repositoryRef);
      expect(result.checks.map((check) => check.status)).toEqual(["success", "pending"]);
    }),
  );

  it.effect("loads the changed file count from the CLI diff", () =>
    Effect.gen(function* () {
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) => {
            if (input.args.includes("view"))
              return Effect.succeed(
                TestHost.processOutput(
                  JSON.stringify({ ...pullRequest, additions: -1, deletions: -1 }),
                ),
              );
            if (input.args[0] === "auth")
              return Effect.succeed(
                TestHost.processOutput("Logged in to http://git.sankuai.com as reviewer (via CLI)"),
              );
            if (input.args.includes("diff")) {
              expect(input.args).toContain("--name-only");
              return Effect.succeed(TestHost.processOutput("src/one.ts\nsrc/two.ts\n"));
            }
            return Effect.succeed(
              TestHost.processOutput(JSON.stringify({ statusChecks: [], mergeChecks: [] })),
            );
          }),
        ),
      );
      const result = yield* provider.getChangeRequest(repositoryRef);
      expect(result.changedFiles).toBe(2);
      expect(result.additions).toBe(0);
      expect(result.deletions).toBe(0);
      expect(result.viewerPermissions?.verdicts).toContain("approve");
      expect(result.viewerPermissions.requestReviewers).toBe(true);
    }),
  );

  it.effect(
    "reuses the changed file count while commit ids and diff stats are unchanged and re-reads on change",
    () =>
      Effect.gen(function* () {
        let diffCalls = 0;
        let currentPr = pullRequest;
        let diffStdout = "src/one.ts\nsrc/two.ts\n";
        const provider = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) => {
              if (input.args.includes("view")) {
                const number = Number(input.args[input.args.indexOf("view") + 1]);
                const pr =
                  number === 23
                    ? { ...pullRequest, id: 23, additions: 0, deletions: 0 }
                    : currentPr;
                return Effect.succeed(TestHost.processOutput(JSON.stringify(pr)));
              }
              if (input.args[0] === "auth")
                return Effect.succeed(
                  TestHost.processOutput(
                    "Logged in to http://git.sankuai.com as reviewer (via CLI)",
                  ),
                );
              if (input.args.includes("diff")) {
                diffCalls += 1;
                return Effect.succeed(TestHost.processOutput(diffStdout));
              }
              return Effect.succeed(
                TestHost.processOutput(JSON.stringify({ statusChecks: [], mergeChecks: [] })),
              );
            }),
          ),
        );

        expect((yield* provider.getChangeRequest(repositoryRef)).changedFiles).toBe(2);
        expect(diffCalls).toBe(1);

        // A local invalidation clears the CLI read cache but not the commit-keyed file count.
        yield* provider.forgetChangeRequestReads!({ repository: repositoryRef.repository });
        expect((yield* provider.getChangeRequest(repositoryRef)).changedFiles).toBe(2);
        expect(diffCalls).toBe(1);

        // A new head commit invalidates the cached count and re-runs the diff.
        currentPr = {
          ...pullRequest,
          fromRef: { ...pullRequest.fromRef, commitId: "c".repeat(40) },
        };
        diffStdout = "src/one.ts\nsrc/two.ts\nsrc/three.ts\n";
        yield* provider.forgetChangeRequestReads!({ repository: repositoryRef.repository });
        expect((yield* provider.getChangeRequest(repositoryRef)).changedFiles).toBe(3);
        expect(diffCalls).toBe(2);

        // A new PR whose diff is still 0/0/0 is not cached, so the next read checks again.
        const newPrRef = { ...repositoryRef, number: 23 };
        diffStdout = "";
        expect((yield* provider.getChangeRequest(newPrRef)).changedFiles).toBe(0);
        expect(diffCalls).toBe(3);
        yield* provider.forgetChangeRequestReads!({ repository: repositoryRef.repository });
        expect((yield* provider.getChangeRequest(newPrRef)).changedFiles).toBe(0);
        expect(diffCalls).toBe(4);
      }),
  );

  it.effect.each([
    { stdout: "not json", message: "invalid JSON" },
    {
      stdout: JSON.stringify([{ ...pullRequest, additions: "invalid" }]),
      message: "unexpected response fields",
    },
  ])("reports malformed CLI responses: $message", ({ stdout, message }) =>
    Effect.gen(function* () {
      const provider = yield* Provider.make.pipe(
        Effect.provide(layerFor(() => Effect.succeed(TestHost.processOutput(stdout)))),
      );
      const result = yield* provider
        .listChangeRequests({
          ...repositoryRef,
          state: "open",
          involvement: "all",
          viewer: "reviewer",
          limit: 20,
        })
        .pipe(Effect.result);
      expect(Result.isFailure(result) && result.failure.detail).toContain(message);
    }),
  );

  it.effect("advances pagination by raw rows even when review filtering removes them", () =>
    Effect.gen(function* () {
      const rows = [
        pullRequest,
        { ...pullRequest, id: 23, reviewers: [] },
        { ...pullRequest, id: 24 },
      ];
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor(() => Effect.succeed(TestHost.processOutput(JSON.stringify(rows)))),
        ),
      );
      const page = yield* provider.listChangeRequests({
        ...repositoryRef,
        state: "open",
        involvement: "reviewing",
        viewer: "reviewer",
        limit: 2,
      });
      expect(page.items.map((pr) => pr.number)).toEqual([22]);
      expect(page.cursorAdvance).toBe(2);
      expect(page.continues).toBe(true);
    }),
  );

  it.effect(
    "caches verified viewer across cwds for 30 minutes and invalidates on global refresh or unauthenticated errors",
    () =>
      Effect.gen(function* () {
        let authCalls = 0;
        let repoViewCalls = 0;
        let failViewWith401 = false;
        const authResponses: Array<
          | { readonly ok: true; readonly stdout: string }
          | { readonly ok: false; readonly stderr: string }
        > = [
          { ok: false, stderr: "error: no token found. Run code-cli auth login" },
          { ok: true, stdout: "Logged in to http://git.sankuai.com as author (via CLI, offline)" },
          { ok: true, stdout: "Logged in to http://git.sankuai.com as author (via CLI)" },
          { ok: true, stdout: "Logged in to http://git.sankuai.com as reviewer (via CLI)" },
          { ok: true, stdout: "Logged in to http://git.sankuai.com as reauthed-viewer (via CLI)" },
          { ok: true, stdout: "Logged in to http://git.sankuai.com as updated-viewer (via CLI)" },
        ];
        const provider = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) => {
              if (input.args[0] === "auth") {
                const next = authResponses[authCalls]!;
                authCalls++;
                return next.ok
                  ? Effect.succeed(TestHost.processOutput(next.stdout))
                  : Effect.fail(
                      new VcsProcessExitError({
                        operation: input.operation,
                        command: input.command,
                        cwd: input.cwd,
                        exitCode: 1,
                        detail: "Authentication failed.",
                        failureKind: input.classifyFailure?.(next.stderr) ?? "command-failed",
                      }),
                    );
              }
              if (input.args.includes("view")) {
                if (failViewWith401)
                  return Effect.fail(
                    new VcsProcessExitError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      exitCode: 1,
                      detail: "Unauthorized",
                      failureKind:
                        input.classifyFailure?.("error: HTTP 401 Unauthorized") ?? "command-failed",
                    }),
                  );
                if (input.args.includes(repositoryRef.repository)) repoViewCalls++;
                return Effect.succeed(TestHost.processOutput(JSON.stringify(pullRequest)));
              }
              if (input.args.includes("diff"))
                return Effect.succeed(TestHost.processOutput("src/one.ts\n"));
              return Effect.succeed(
                TestHost.processOutput(JSON.stringify({ statusChecks: [], mergeChecks: [] })),
              );
            }),
          ),
        );

        // Initial unauthenticated and offline probes fail and are never cached, even within 15s.
        expect((yield* Effect.flip(provider.getViewer({ cwd: "/repo-a" }))).reason).toBe(
          "unauthenticated",
        );
        expect((yield* Effect.flip(provider.getViewer({ cwd: "/repo-a" }))).reason).toBe("failed");
        expect(yield* provider.getViewer({ cwd: "/repo-a" })).toBe("author");
        expect(authCalls).toBe(3);

        // Within 30 minutes (and past MCodeCli's 15s ordinary read TTL), different cwds/repos reuse auth.
        yield* TestClock.adjust("2 minutes");
        expect(yield* provider.getViewer({ cwd: "/repo-b" })).toBe("author");
        const detail = yield* provider.getChangeRequest({
          ...repositoryRef,
          cwd: "/repo-c",
          repository: "other/repo",
        });
        expect(detail.viewerPermissions.verdicts).toEqual(["comment"]);
        expect(authCalls).toBe(3);

        // Repo-scoped and preserveAuth invalidations clear PR reads without dropping auth; global refresh drops auth too.
        yield* provider.getChangeRequestSummary!(repositoryRef);
        yield* provider.getChangeRequestSummary!(repositoryRef);
        expect(repoViewCalls).toBe(1);
        yield* provider.forgetChangeRequestReads!({ repository: repositoryRef.repository });
        yield* provider.getChangeRequestSummary!(repositoryRef);
        expect(repoViewCalls).toBe(2);
        expect(yield* provider.getViewer({ cwd: "/repo-d" })).toBe("author");
        expect(authCalls).toBe(3);

        yield* provider.forgetChangeRequestReads!({ preserveAuth: true });
        yield* provider.getChangeRequestSummary!(repositoryRef);
        expect(repoViewCalls).toBe(3);
        expect(yield* provider.getViewer({ cwd: "/repo-d" })).toBe("author");
        expect(authCalls).toBe(3);

        yield* provider.forgetChangeRequestReads!();
        expect(yield* provider.getViewer({ cwd: "/repo-d" })).toBe("reviewer");
        expect(authCalls).toBe(4);

        // A 401 from another operation invalidates auth immediately.
        failViewWith401 = true;
        expect(
          (yield* Effect.flip(provider.getChangeRequestSummary!({ ...repositoryRef, number: 99 })))
            .reason,
        ).toBe("unauthenticated");
        expect(yield* provider.getViewer({ cwd: "/repo-e" })).toBe("reauthed-viewer");
        expect(authCalls).toBe(5);

        // The extended TTL still serves the cached account, then getViewer probes code-cli again.
        yield* TestClock.adjust("29 minutes");
        expect(yield* provider.getViewer({ cwd: "/repo-a" })).toBe("reauthed-viewer");
        expect(authCalls).toBe(5);

        yield* TestClock.adjust("2 minutes");
        expect(yield* provider.getViewer({ cwd: "/repo-a" })).toBe("updated-viewer");
        expect(authCalls).toBe(6);
      }),
  );

  it.effect(
    "shares repeated list and detail reads and refreshes them on invalidation or writes",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const provider = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) => {
              calls.push(input.args.join(" "));
              if (input.args[0] === "auth")
                return Effect.succeed(
                  TestHost.processOutput(
                    "Logged in to http://git.sankuai.com as reviewer (via CLI)",
                  ),
                );
              if (input.args.includes("view"))
                return Effect.succeed(TestHost.processOutput(JSON.stringify(pullRequest)));
              if (input.args.includes("list"))
                return Effect.succeed(
                  TestHost.processOutput(
                    JSON.stringify([
                      pullRequest,
                      { ...pullRequest, id: 23, title: "Second" },
                      {
                        ...pullRequest,
                        id: 24,
                        title: "Other",
                        author: { mis: "other", name: "Other" },
                      },
                    ]),
                  ),
                );
              if (input.args.includes("diff"))
                return Effect.succeed(TestHost.processOutput("src/one.ts\n"));
              if (input.args.includes("checks"))
                return Effect.succeed(
                  TestHost.processOutput(JSON.stringify({ statusChecks: [], mergeChecks: [] })),
                );
              return Effect.succeed(TestHost.processOutput(""));
            }),
          ),
        );
        const listInput = {
          ...repositoryRef,
          state: "open" as const,
          involvement: "all" as const,
          viewer: "reviewer",
          limit: 20,
        };
        const views = () =>
          calls.filter((call) => call.startsWith("pr -R team/service view")).length;
        const lists = () =>
          calls.filter((call) => call.startsWith("pr -R team/service list")).length;

        yield* provider.listChangeRequests(listInput);
        yield* provider.listChangeRequests(listInput);
        expect(lists()).toBe(1);

        yield* provider.getChangeRequest(repositoryRef);
        yield* provider.getChangeRequest(repositoryRef);
        expect(views()).toBe(1);

        yield* provider.forgetChangeRequestReads!({ repository: repositoryRef.repository });
        yield* provider.getChangeRequest(repositoryRef);
        expect(views()).toBe(2);

        yield* provider.comment({ ...repositoryRef, body: "hi" });
        yield* provider.getChangeRequest(repositoryRef);
        expect(views()).toBe(3);

        yield* provider.listChangeRequests(listInput);
        expect(lists()).toBe(2);
        const authoredInput = {
          ...listInput,
          involvement: "authored" as const,
          viewer: pullRequest.author.mis,
          limit: 1,
        };
        const firstAuthoredPage = yield* provider.listChangeRequests(authoredInput);
        expect(firstAuthoredPage.items.map((pr) => pr.number)).toEqual([22]);
        expect(firstAuthoredPage).toMatchObject({
          cursorAdvance: 1,
          truncated: false,
          continues: true,
        });
        expect(lists()).toBe(2);
        const secondAuthoredPage = yield* provider.listChangeRequests({
          ...authoredInput,
          cursor: { delivered: 1, updatedBefore: "" },
        });
        expect(secondAuthoredPage.items.map((pr) => pr.number)).toEqual([23]);
        expect(secondAuthoredPage).toMatchObject({
          cursorAdvance: 1,
          truncated: false,
          continues: false,
        });
        expect(lists()).toBe(2);

        yield* provider.forgetChangeRequestReads!({ repository: repositoryRef.repository });
        yield* provider.listChangeRequests(listInput);
        expect(lists()).toBe(3);

        yield* provider.comment({ ...repositoryRef, body: "again" });
        yield* provider.listChangeRequests(listInput);
        expect(lists()).toBe(4);
        yield* provider.listChangeRequests(authoredInput);
        expect(lists()).toBe(4);

        yield* provider.forgetChangeRequestReads!();
        yield* provider.listChangeRequests(listInput);
        expect(lists()).toBe(5);

        yield* TestClock.adjust("16 seconds");
        yield* provider.listChangeRequests(listInput);
        expect(lists()).toBe(6);
      }),
  );

  it.effect("queries authored pull requests when the unfiltered list may be truncated", () =>
    Effect.gen(function* () {
      const lists: ReadonlyArray<string>[] = [];
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) => {
            if (input.args.includes("list")) {
              lists.push(input.args);
              return Effect.succeed(
                TestHost.processOutput(
                  JSON.stringify([pullRequest, { ...pullRequest, id: 23, title: "Second" }]),
                ),
              );
            }
            return Effect.succeed(TestHost.processOutput(""));
          }),
        ),
      );
      const base = {
        ...repositoryRef,
        state: "open" as const,
        viewer: pullRequest.author.mis,
      };
      const all = yield* provider.listChangeRequests({ ...base, involvement: "all", limit: 1 });
      expect(all.items.map((pr) => pr.number)).toEqual([22]);
      expect(all.continues).toBe(true);
      const authored = yield* provider.listChangeRequests({
        ...base,
        involvement: "authored",
        limit: 1,
      });
      expect(authored.items.map((pr) => pr.number)).toEqual([22]);
      expect(lists.map((args) => args.includes("--author"))).toEqual([false, true]);
    }),
  );

  it.effect("returns headSha from getViewerPermissions only when includeHeadSha is true", () =>
    Effect.gen(function* () {
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) =>
            Effect.succeed(
              TestHost.processOutput(
                input.args[0] === "auth"
                  ? "Logged in to http://git.sankuai.com as reviewer (via CLI)"
                  : JSON.stringify(pullRequest),
              ),
            ),
          ),
        ),
      );

      const basePermissions = yield* provider.getViewerPermissions(repositoryRef);
      const withHead = yield* provider.getViewerPermissions({
        ...repositoryRef,
        includeHeadSha: true,
      });

      expect("headSha" in basePermissions).toBe(false);
      expect(withHead.headSha).toBe(pullRequest.fromRef.commitId);
    }),
  );

  it.effect(
    "lists repository default reviewers and falls back to viewer's recent PRs when repo defaults are empty",
    () =>
      Effect.gen(function* () {
        const providerWithDefaults = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) =>
              Effect.succeed(
                TestHost.processOutput(
                  input.args[0] === "repo" && input.args.includes("reviewers")
                    ? JSON.stringify([
                        { mis: "alice", name: "Alice" },
                        { mis: "bob", name: "Bob" },
                        { mis: "alice", name: "Alice" },
                      ])
                    : "[]",
                ),
              ),
            ),
          ),
        );
        const repoDefaults = yield* providerWithDefaults.listRepositoryDefaultReviewers!({
          cwd: repositoryRef.cwd,
          host: repositoryRef.host,
          repository: repositoryRef.repository,
        });
        expect(repoDefaults).toEqual({
          reviewers: ["alice", "bob"],
          sourceKind: "repo_default",
        });

        const calls: ReadonlyArray<string>[] = [];
        const providerFallback = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) => {
              calls.push(input.args);
              if (input.args[0] === "repo" && input.args.includes("reviewers")) {
                return Effect.succeed(TestHost.processOutput("[]"));
              }
              if (input.args[0] === "auth") {
                return Effect.succeed(
                  TestHost.processOutput(
                    "Logged in to http://git.sankuai.com as meituan_dev (via CLI)",
                  ),
                );
              }
              return Effect.succeed(
                TestHost.processOutput(
                  JSON.stringify([
                    {
                      ...pullRequest,
                      author: { mis: "meituan_dev", name: "Dev" },
                      reviewers: [
                        { mis: "meituan_dev", name: "Dev", approved: false, action: "NULL" },
                        { mis: "carol", name: "Carol", approved: false, action: "NULL" },
                        { mis: "dave", name: "Dave", approved: false, action: "NULL" },
                      ],
                    },
                  ]),
                ),
              );
            }),
          ),
        );
        const recentFallback = yield* providerFallback.listRepositoryDefaultReviewers!({
          cwd: repositoryRef.cwd,
          host: repositoryRef.host,
          repository: repositoryRef.repository,
        });
        expect(recentFallback).toEqual({
          reviewers: ["carol", "dave"],
          sourceKind: "recent_pr",
        });
        expect(
          calls.some(
            (args) =>
              args[0] === "pr" &&
              args.includes("list") &&
              args.includes("--author") &&
              args.includes("meituan_dev"),
          ),
        ).toBe(true);
      }),
  );

  it.effect(
    "falls back to recent PRs when code-cli repo reviewers returns non-JSON, but surfaces unauthenticated errors",
    () =>
      Effect.gen(function* () {
        const providerNonJson = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) => {
              if (input.args[0] === "repo" && input.args.includes("reviewers")) {
                return Effect.succeed(TestHost.processOutput("not json"));
              }
              if (input.args[0] === "auth") {
                return Effect.succeed(
                  TestHost.processOutput(
                    "Logged in to http://git.sankuai.com as meituan_dev (via CLI)",
                  ),
                );
              }
              return Effect.succeed(
                TestHost.processOutput(
                  JSON.stringify([
                    {
                      ...pullRequest,
                      author: { mis: "meituan_dev", name: "Dev" },
                      reviewers: [{ mis: "erin", name: "Erin", approved: false, action: "NULL" }],
                    },
                  ]),
                ),
              );
            }),
          ),
        );
        expect(
          yield* providerNonJson.listRepositoryDefaultReviewers!({
            cwd: repositoryRef.cwd,
            host: repositoryRef.host,
            repository: repositoryRef.repository,
          }),
        ).toEqual({
          reviewers: ["erin"],
          sourceKind: "recent_pr",
        });

        const providerUnauth = yield* Provider.make.pipe(
          Effect.provide(
            layerFor((input) =>
              Effect.fail(
                new VcsProcessExitError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: "Authentication failed.",
                  failureKind:
                    input.classifyFailure?.("error: HTTP 401 Unauthorized") ?? "command-failed",
                }),
              ),
            ),
          ),
        );
        const failure = yield* Effect.flip(
          providerUnauth.listRepositoryDefaultReviewers!({
            cwd: repositoryRef.cwd,
            host: repositoryRef.host,
            repository: repositoryRef.repository,
          }),
        );
        expect(failure.reason).toBe("unauthenticated");
      }),
  );

  it.effect("marks remarks as unavailable when activity comes from assignments only", () =>
    Effect.gen(function* () {
      const calls: ReadonlyArray<string>[] = [];
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) => {
            calls.push(input.args);
            return Effect.succeed(
              TestHost.processOutput(
                JSON.stringify([
                  {
                    id: "c1",
                    author: "reviewer",
                    text: "Top-level note",
                    path: "",
                    line: 0,
                    state: "OPEN",
                    createdDate: "2026-10-16 18:36",
                    source: "human",
                  },
                ]),
              ),
            );
          }),
        ),
      );
      const activity = yield* provider.getChangeRequestActivity!(repositoryRef);
      expect(calls).toEqual([
        ["pr", "-R", "team/service", "comments", "22", "--state", "all", "--json"],
      ]);
      expect(activity).toMatchObject({
        commentCount: 1,
        commentsTruncated: true,
        reviewThreadsTruncated: true,
        remarksUnavailable: true,
      });
      expect(activity.comments).toHaveLength(1);
    }),
  );

  it.effect("reports hasReviewers and headSha on getChangeRequestSummary", () =>
    Effect.gen(function* () {
      const provider = yield* Provider.make.pipe(
        Effect.provide(
          layerFor((input) =>
            Effect.succeed(
              TestHost.processOutput(
                JSON.stringify(
                  input.args.includes("43")
                    ? {
                        ...pullRequest,
                        id: 43,
                        fromRef: { ...pullRequest.fromRef, commitId: "  " },
                      }
                    : {
                        ...pullRequest,
                        reviewers: [
                          { mis: "carol", name: "Carol", approved: false, action: "NULL" },
                        ],
                      },
                ),
              ),
            ),
          ),
        ),
      );
      const summary = yield* provider.getChangeRequestSummary!(repositoryRef);
      expect(summary.hasReviewers).toBe(true);
      expect(summary.headSha).toBe(pullRequest.fromRef.commitId);
      const withoutSha = yield* provider.getChangeRequestSummary!({ ...repositoryRef, number: 43 });
      expect(withoutSha.headSha).toBeUndefined();
    }),
  );
});

const gitOutput = (stdout: string, exitCode = 0): SourceControlHost.SourceControlGitOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(exitCode),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const makeProvider = (input: {
  readonly pr: unknown;
  readonly git?: (
    args: ReadonlyArray<string>,
  ) => { readonly stdout?: string; readonly exitCode?: number } | null;
}) =>
  Effect.gen(function* () {
    const calls: ReadonlyArray<string>[] = [];
    const gitRequests: Array<{
      readonly args: ReadonlyArray<string>;
      readonly allowNonZeroExit: boolean;
      readonly routine: boolean;
    }> = [];
    const hostLayer = TestHost.layer({
      process: {
        run: (request) => {
          if (request.args[0] === "auth")
            return Effect.succeed(
              TestHost.processOutput("Logged in to http://git.sankuai.com as reviewer (via CLI)"),
            );
          if (request.args.includes("view"))
            return Effect.succeed(TestHost.processOutput(JSON.stringify(input.pr)));
          if (request.args.includes("checks"))
            return Effect.succeed(
              TestHost.processOutput(JSON.stringify({ statusChecks: [], mergeChecks: [] })),
            );
          if (request.args.includes("diff"))
            return Effect.succeed(TestHost.processOutput("src/one.ts\n"));
          return Effect.succeed(TestHost.processOutput(""));
        },
      },
      git: {
        execute: (request) =>
          Effect.suspend(() => {
            calls.push(request.args);
            gitRequests.push({
              args: request.args,
              allowNonZeroExit: request.allowNonZeroExit === true,
              routine: request.routine === true,
            });
            const response = input.git?.(request.args) ?? null;
            if (response === null) return Effect.die(new Error("Unexpected git command"));
            const exitCode = response.exitCode ?? 0;
            if (exitCode !== 0 && request.allowNonZeroExit !== true) {
              return Effect.fail(
                new GitCommandError({
                  operation: request.operation,
                  command: "git",
                  cwd: request.cwd,
                  argumentCount: request.args.length,
                  exitCode,
                  detail: "Git command failed.",
                }),
              );
            }
            return Effect.succeed(gitOutput(response.stdout ?? "", exitCode));
          }),
      },
    });
    const layer = Layer.merge(MCodeCli.layer.pipe(Layer.provide(hostLayer)), hostLayer);
    const provider = yield* Provider.make.pipe(Effect.provide(layer));
    return { provider, calls, gitRequests };
  });

const remoteLine =
  "origin\tgit@git.sankuai.com:team/service.git (fetch)\norigin\tgit@git.sankuai.com:team/service.git (push)\n";

const mergedPullRequest = (patch: Record<string, unknown> = {}) => ({
  ...pullRequest,
  state: "MERGED",
  ...patch,
});

describe("Meituan merge commit anchors", () => {
  it("extracts merge commit fields from PR JSON and tolerates malformed dates", () => {
    const sha = "c".repeat(40);
    const merged = {
      ...pullRequest,
      state: "MERGED" as const,
      mergeCommitSha: sha,
      mergedDate: "2026-10-17T09:30:00+08:00",
      closedDate: "not-a-date",
    };
    expect(mergeCommitShaOf(merged as unknown as typeof pullRequest)).toBe(sha);
    expect(mergedAtOf(merged as unknown as typeof pullRequest)).toBe("2026-10-17T01:30:00.000Z");
    expect(
      mergedAtOf({
        ...merged,
        mergedDate: "invalid",
        closedDate: "invalid",
      } as unknown as typeof pullRequest),
    ).toBeNull();
    const nested = {
      ...pullRequest,
      state: "MERGED" as const,
      mergeCommit: { id: "d".repeat(40) },
      mergedDate: null,
      closedDate: "invalid",
    };
    expect(changeRequest(nested as unknown as typeof pullRequest).mergeCommitSha).toBe(
      "d".repeat(40),
    );
    expect(changeRequest(nested as unknown as typeof pullRequest).mergedAt).toBeNull();

    const declined = {
      ...pullRequest,
      state: "DECLINED" as const,
      mergeCommitSha: "e".repeat(40),
      mergeCommit: { id: "f".repeat(40) },
      mergedDate: "2026-10-17 09:30",
      closedDate: "2026-10-17 10:00",
    };
    expect(mergedAtOf(declined as unknown as typeof pullRequest)).toBeNull();
    expect(mergeCommitShaOf(declined as unknown as typeof pullRequest)).toBeNull();
    const declinedChange = changeRequest(declined as unknown as typeof pullRequest);
    expect(declinedChange.mergedAt).toBeNull();
    expect(declinedChange.mergeCommitSha).toBeUndefined();
  });

  it.effect("reads mergeCommitSha and mergedAt from PR JSON without git lookups", () =>
    Effect.gen(function* () {
      const sha = "c".repeat(40);
      const { provider, calls } = yield* makeProvider({
        pr: mergedPullRequest({
          mergeCommitSha: sha,
          mergedDate: "2026-10-17T09:30:00+08:00",
        }),
      });
      const summary = yield* provider.getChangeRequestSummary!(repositoryRef);
      expect(summary.mergeCommitSha).toBe(sha);
      expect(summary.mergedAt).toBe("2026-10-17T01:30:00.000Z");
      expect(calls).toEqual([]);
    }),
  );

  it.effect("falls back to the local merge commit when PR JSON carries no anchor", () =>
    Effect.gen(function* () {
      const headSha = "a".repeat(40);
      const mergeSha = "c".repeat(40);
      const { provider, calls } = yield* makeProvider({
        pr: mergedPullRequest({ fromRef: { ...pullRequest.fromRef, commitId: headSha } }),
        git: (args) => {
          if (args[0] === "remote") return { stdout: remoteLine };
          if (args[0] === "rev-parse")
            return {
              stdout: `${
                (args.at(-1) ?? "").startsWith(`${headSha}^{commit}`) ? headSha : "b".repeat(40)
              }\n`,
            };
          if (args[0] === "cat-file") return { stdout: "" };
          if (args[0] === "merge-base") return { exitCode: 0 };
          if (args[0] === "log")
            return {
              stdout: `${mergeSha}\x1f${headSha}\x1f2026-10-17T01:30:00+08:00\x1e\n`,
            };
          return null;
        },
      });
      const summary = yield* provider.getChangeRequestSummary!(repositoryRef);
      expect(summary.mergeCommitSha).toBe(mergeSha);
      expect(summary.mergedAt).toBe("2026-10-16T17:30:00.000Z");
      expect(summary.headSha).toBe(headSha);
      const detail = yield* provider.getChangeRequest(repositoryRef);
      expect(detail.mergeCommitSha).toBe(mergeSha);
      expect(detail.mergedAt).toBe("2026-10-16T17:30:00.000Z");
      expect(calls.filter((args) => args[0] === "remote").length).toBeGreaterThanOrEqual(1);
    }),
  );

  it.effect("uses the head commit for fast-forward merges", () =>
    Effect.gen(function* () {
      const headSha = "a".repeat(40);
      const { provider } = yield* makeProvider({
        pr: mergedPullRequest({ fromRef: { ...pullRequest.fromRef, commitId: headSha } }),
        git: (args) => {
          if (args[0] === "remote") return { stdout: remoteLine };
          if (args[0] === "rev-parse")
            return {
              stdout: `${
                (args.at(-1) ?? "").startsWith(`${headSha}^{commit}`) ? headSha : "b".repeat(40)
              }\n`,
            };
          if (args[0] === "cat-file") return { stdout: "" };
          if (args[0] === "merge-base") return { exitCode: 0 };
          if (args[0] === "log") return { stdout: "" };
          if (args[0] === "show") return { stdout: "2026-10-17T03:00:00+08:00\n" };
          return null;
        },
      });
      const summary = yield* provider.getChangeRequestSummary!(repositoryRef);
      expect(summary.mergeCommitSha).toBe(headSha);
      expect(summary.mergedAt).toBe("2026-10-16T19:00:00.000Z");
    }),
  );

  it.effect("finds squash merges by PR number in the commit message", () =>
    Effect.gen(function* () {
      const headSha = "a".repeat(40);
      const squashSha = "e".repeat(40);
      const { provider, gitRequests } = yield* makeProvider({
        pr: mergedPullRequest({ fromRef: { ...pullRequest.fromRef, commitId: headSha } }),
        git: (args) => {
          if (args[0] === "remote") return { stdout: remoteLine };
          if (args[0] === "rev-parse")
            return {
              stdout: `${
                (args.at(-1) ?? "").startsWith(`${headSha}^{commit}`) ? headSha : "b".repeat(40)
              }\n`,
            };
          if (args[0] === "cat-file") return { stdout: "" };
          if (args[0] === "merge-base") return { exitCode: 1 };
          if (args[0] === "log")
            return {
              stdout: [
                `${"f".repeat(40)}\x1fchore: unrelated\x1f\x1f2026-10-16T01:00:00+08:00\x1e`,
                `${squashSha}\x1ffeat: update service (#22)\x1f\x1f2026-10-17T03:00:00+08:00\x1e`,
              ].join("\n"),
            };
          return null;
        },
      });
      const summary = yield* provider.getChangeRequestSummary!(repositoryRef);
      expect(summary.mergeCommitSha).toBe(squashSha);
      expect(summary.mergedAt).toBe("2026-10-16T19:00:00.000Z");
      expect(gitRequests.length).toBeGreaterThan(0);
      expect(gitRequests.every((request) => request.allowNonZeroExit && request.routine)).toBe(
        true,
      );
      expect(
        gitRequests.some(
          (request) => request.args[0] === "merge-base" && request.args[1] === "--is-ancestor",
        ),
      ).toBe(true);
    }),
  );

  it.effect("finds squash merges by patch-id when the message lacks the PR number", () =>
    Effect.gen(function* () {
      const headSha = "a".repeat(40);
      const squashSha = "e".repeat(40);
      const baseSha = "b".repeat(40);
      const diff = [
        "diff --git a/src/service.ts b/src/service.ts",
        "index 1111111..2222222 100644",
        "--- a/src/service.ts",
        "+++ b/src/service.ts",
        "@@ -1,2 +1,2 @@",
        "-old line",
        "+new line",
      ].join("\n");
      const { provider } = yield* makeProvider({
        pr: mergedPullRequest({ fromRef: { ...pullRequest.fromRef, commitId: headSha } }),
        git: (args) => {
          if (args[0] === "remote") return { stdout: remoteLine };
          if (args[0] === "rev-parse")
            return {
              stdout: `${
                (args.at(-1) ?? "").startsWith(`${headSha}^{commit}`) ? headSha : baseSha
              }\n`,
            };
          if (args[0] === "cat-file") return { stdout: "" };
          if (args[0] === "merge-base")
            return args[1] === "--is-ancestor" ? { exitCode: 1 } : { stdout: `${baseSha}\n` };
          if (args[0] === "log")
            return {
              stdout: `${squashSha}\x1fUpdate service\x1f\x1f2026-10-17T03:00:00+08:00\x1e\n`,
            };
          if (args[0] === "diff") return { stdout: diff };
          return null;
        },
      });
      const summary = yield* provider.getChangeRequestSummary!(repositoryRef);
      expect(summary.mergeCommitSha).toBe(squashSha);
      expect(summary.mergedAt).toBe("2026-10-16T19:00:00.000Z");
    }),
  );

  it.effect("degrades gracefully when the checkout does not match or git fails", () =>
    Effect.gen(function* () {
      const mismatch = yield* makeProvider({
        pr: mergedPullRequest({ fromRef: { ...pullRequest.fromRef, commitId: "a".repeat(40) } }),
        git: (args) =>
          args[0] === "remote"
            ? { stdout: "origin\tgit@git.sankuai.com:other/repo.git (fetch)\n" }
            : null,
      });
      const mismatchSummary = yield* mismatch.provider.getChangeRequestSummary!(repositoryRef);
      expect(mismatchSummary.mergeCommitSha).toBeUndefined();
      expect(mismatchSummary.mergedAt).toBeNull();
      expect(mismatch.calls).toEqual([["remote", "-v"]]);

      const failing = yield* makeProvider({
        pr: mergedPullRequest({ fromRef: { ...pullRequest.fromRef, commitId: "a".repeat(40) } }),
        git: () => {
          throw new Error("git unavailable");
        },
      });
      const failingSummary = yield* failing.provider.getChangeRequestSummary!(repositoryRef);
      expect(failingSummary.mergeCommitSha).toBeUndefined();
      expect(failingSummary.mergedAt).toBeNull();
    }),
  );
});
