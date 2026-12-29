import { CommandId, parseBranchIssueUrl, type ThreadId } from "@t3tools/contracts";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import {
  definition as meituan,
  parsePullRequestUrl,
} from "@t3tools/source-control-meituan/shared/definition";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as BranchIssues from "../sourceControl/BranchIssueService.ts";
import * as Providers from "../sourceControl/SourceControlProviderRegistry.ts";
import {
  pullRequestUrlMatchesLink,
  pullRequestUrlsMatch,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import { executionIsActive } from "../work-items/decide.ts";

interface Repo {
  readonly repository: string;
  readonly cwd: string;
  readonly branch: string;
  readonly alias: string;
  readonly headSha: string;
  readonly releases: readonly string[];
}

class ReleasePrepError extends Schema.TaggedError<ReleasePrepError>()("ReleasePrepError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.reason;
  }
}

const mepIssue = (url: string) => {
  const ref = parseBranchIssueUrl(url);
  return ref?.provider === "meituan"
    ? Effect.succeed(ref)
    : Effect.fail(new ReleasePrepError({ reason: "无法识别 MEP 需求链接，请检查关联的工作项。" }));
};

export const makeMeituanReleasePrep = Effect.gen(function* () {
  const threads = yield* Threads.ThreadManagementService;
  const workItems = yield* WorkItems.WorkItemService;
  const branches = yield* BranchIssues.BranchIssueService;
  const providers = yield* Providers.SourceControlProviderRegistry;
  const fs = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;

  const getThread = Effect.fn("MeituanReleasePrep.getThread")(function* (threadId: ThreadId) {
    const thread = yield* threads.getThreadShell(threadId);
    if (!thread || thread.deletedAt !== null || thread.archivedAt !== null) {
      return yield* new ReleasePrepError({ reason: "线程不存在或已归档。" });
    }
    return thread;
  });

  const repositoryHandle = Effect.fn("MeituanReleasePrep.repositoryHandle")(function* (repo: Repo) {
    const { provider, context } = yield* providers.resolveHandle({ cwd: repo.cwd, refresh: true });
    if (
      provider.kind !== meituan.kind ||
      !context ||
      provider.repositoryNameFromRemoteUrl?.(context.remoteUrl)?.toLowerCase() !==
        repo.repository.toLowerCase()
    ) {
      return yield* new ReleasePrepError({
        reason: `${repo.alias} 的远端与选择的美团仓库不一致。`,
      });
    }
    return { provider, context };
  });

  const branchIssue = Effect.fn("MeituanReleasePrep.branchIssue")(function* (repo: Repo) {
    const { provider, context } = yield* repositoryHandle(repo);
    if (!provider.issues?.list || !provider.issues.update) {
      return yield* new ReleasePrepError({ reason: "请先启用美团代码和需求集成。" });
    }
    // A cached empty result could cause the workflow to create a second ONES requirement.
    const issues = yield* provider.issues
      .list({
        cwd: repo.cwd,
        branch: repo.branch,
        context,
        requireCurrent: true,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleasePrepError({
              reason: `无法查询 ${repo.repository} 的 ${repo.branch} 分支绑定，请检查分支和 MCode 权限。`,
              cause,
            }),
        ),
      );
    const urls = new Set<string>();
    for (const issue of issues) urls.add((yield* mepIssue(issue.url)).url);
    if (urls.size > 1) {
      return yield* new ReleasePrepError({
        reason: `${repo.repository} 的 ${repo.branch} 分支绑定了多个 MEP 工作项。`,
      });
    }
    return urls.values().next().value ?? null;
  });

  const threadIssue = Effect.fn("MeituanReleasePrep.threadIssue")(function* (threadId: ThreadId) {
    const thread = yield* getThread(threadId);
    // WorkItemService.list({threadId}) only covers sources. An execution also owns its work item.
    const rows = yield* sql<{ url: string }>`
      SELECT DISTINCT json_extract(item_json, '$.delivery.issue.url') AS url
      FROM work_items WHERE id IN (
        SELECT work_item_id FROM work_item_threads
        WHERE role IN ('source', 'execution') AND thread_id = ${threadId}
      ) AND json_extract(item_json, '$.delivery.issue.provider') = 'meituan'
    `.pipe(
      Effect.mapError(
        (cause) => new ReleasePrepError({ reason: "无法查询线程关联的工作项。", cause }),
      ),
    );
    const urls = new Set<string>();
    for (const link of [
      ...(thread.issues ?? []).filter((link) => link.tracker === "meituan"),
      ...rows,
    ]) {
      urls.add((yield* mepIssue(link.url)).url);
    }
    if (urls.size > 1) {
      return yield* new ReleasePrepError({
        reason: "线程关联了多个 MEP 工作项，请先明确本次需求。",
      });
    }
    return { thread, url: urls.values().next().value ?? null };
  });

  const findIssue = Effect.fn("MeituanReleasePrep.findIssue")(function* (
    threadId: ThreadId,
    repos: readonly Repo[],
  ): Effect.fn.Return<string | null, Error> {
    let { url } = yield* threadIssue(threadId);
    for (const repo of repos) {
      const bound = yield* branchIssue(repo);
      if (bound && url && bound !== url) {
        return yield* new ReleasePrepError({
          reason: `${repo.repository} 的分支绑定与其他仓库或线程的 MEP 需求冲突，请先核对。`,
        });
      }
      url ??= bound;
    }
    return url;
  });

  const ensureBinding = Effect.fn("MeituanReleasePrep.ensureBinding")(function* (
    repo: Repo,
    issueUrl: string,
  ): Effect.fn.Return<void, Error> {
    const issue = yield* mepIssue(issueUrl);
    yield* repositoryHandle(repo);
    yield* branches
      .update(
        { cwd: repo.cwd, branch: repo.branch, action: "associate", urls: [issue.url] },
        { requireCurrent: true },
      )
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleasePrepError({
              reason:
                cause.reason === "issue-limit"
                  ? `${repo.repository} 已绑定其他 MEP 需求，未修改绑定。`
                  : `无法确认 ${repo.repository} 的 MEP 需求绑定，请核对分支和权限。`,
              cause,
            }),
        ),
      );
    if ((yield* branchIssue(repo)) !== issue.url) {
      return yield* new ReleasePrepError({
        reason: `未能回读确认 ${repo.repository} 的 MEP 需求绑定。`,
      });
    }
  });

  const ensurePr = Effect.fn("MeituanReleasePrep.ensurePr")(function* (
    threadId: ThreadId,
    repo: Repo,
    content: { title: string; body: string },
  ): Effect.fn.Return<{ url: string; number: number }, Error> {
    const thread = yield* getThread(threadId);
    const { provider, context } = yield* repositoryHandle(repo);
    const { cwd, repository, branch } = repo;
    const source = { repository, refName: branch };
    const list = provider
      .listChangeRequests({ cwd, context, repository, source, headSelector: branch, state: "open" })
      .pipe(
        Effect.map((prs) =>
          prs.filter(
            (pr) =>
              pr.state === "open" &&
              pr.baseRefName === "master" &&
              pr.headRefName === branch &&
              pr.headRepositoryNameWithOwner?.toLowerCase() === repository.toLowerCase() &&
              parsePullRequestUrl(pr.url)?.repository.toLowerCase() === repository.toLowerCase(),
          ),
        ),
      );
    let matches = yield* list;
    if (matches.length === 0) {
      // GitManager.createPullRequest can push again. Only the previously pushed branch is in scope.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const bodyFile = yield* fs.makeTempFileScoped({
            prefix: "t3-release-pr-",
            suffix: ".md",
          });
          yield* fs.writeFileString(bodyFile, content.body);
          yield* provider.createChangeRequest({
            cwd,
            context,
            source,
            headSelector: branch,
            target: { repository, refName: "master" },
            baseRefName: "master",
            title: content.title,
            bodyFile,
          });
        }),
      );
      matches = yield* list;
    }
    const pr = matches[0];
    const key = pr && parsePullRequestUrl(pr.url);
    if (
      matches.length !== 1 ||
      !pr ||
      !key ||
      key.number !== pr.number ||
      pr.headSha !== repo.headSha
    ) {
      return yield* new ReleasePrepError({
        reason: `无法确认 ${repository} 的 ${branch} 到 master 的唯一 PR 及其最新提交，请核对后重试。`,
      });
    }
    if (
      !threadPullRequestsOf(thread).some(
        (link) => link.source !== "stack-dismissed" && pullRequestUrlMatchesLink(pr.url, link),
      )
    ) {
      yield* threads.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`release-pr:${yield* randomUuidV4}`),
        threadId,
        host: key.host,
        repository: key.repository,
        number: pr.number,
        url: pr.url,
        source: "created",
      });
    }
    return { url: pr.url, number: pr.number };
  });

  const recordDelivery = Effect.fn("MeituanReleasePrep.recordDelivery")(function* (
    threadId: ThreadId,
    issueUrl: string,
    items: readonly { repo: Repo; url: string }[],
  ): Effect.fn.Return<void, Error> {
    const issue = yield* mepIssue(issueUrl);
    const { thread, url } = yield* threadIssue(threadId);
    if (url && url !== issue.url) {
      return yield* new ReleasePrepError({
        reason: "线程关联的 MEP 需求已更改，请重新核对交付范围。",
      });
    }
    if (
      items.length === 0 ||
      items.some(
        ({ repo, url }) =>
          parsePullRequestUrl(url)?.repository.toLowerCase() !== repo.repository.toLowerCase() ||
          repo.releases.length === 0,
      )
    ) {
      return yield* new ReleasePrepError({ reason: "请检查交付 PR 所属的仓库和发布项。" });
    }
    let item = yield* workItems.associateIssue({
      projectId: thread.projectId,
      threadId,
      issue,
      title: thread.title.slice(0, 300) || `#${issue.id}`,
    });
    const scope = item.delivery?.scope;
    if (!scope || item.delivery?.issue.url !== issue.url || item.archived) {
      return yield* new ReleasePrepError({ reason: "需求关联失败或工作项已归档，请检查工作项。" });
    }
    const requiredPullRequests = [...scope.requiredPullRequests];
    const changedServices = [...scope.changedServices];
    for (const { repo, url } of items) {
      const existing = requiredPullRequests.find((old) => pullRequestUrlsMatch(old, url));
      const revision = existing ?? url;
      if (!existing) requiredPullRequests.push(url);
      for (const appkey of repo.releases) {
        if (
          !changedServices.some(
            (service) =>
              service.appkey === appkey &&
              service.target === "prod" &&
              service.revision === revision,
          )
        ) {
          changedServices.push({ appkey, target: "prod", revision });
        }
      }
    }
    if (requiredPullRequests.length > 100 || changedServices.length > 100) {
      return yield* new ReleasePrepError({
        reason: "合并后的交付范围超过 100 个 PR 或服务，请核对工作项。",
      });
    }
    if (
      requiredPullRequests.length !== scope.requiredPullRequests.length ||
      changedServices.length !== scope.changedServices.length
    ) {
      if (
        item.executions.some(
          (entry) => entry.deliveryRevision !== undefined && executionIsActive(entry),
        )
      ) {
        return yield* new ReleasePrepError({
          reason: "当前工作项正在准备发布计划，请先核对交付范围。",
        });
      }
      item = (yield* workItems.mutate(
        {
          type: "delivery_scope",
          commandId: CommandId.make(`release-scope:${yield* randomUuidV4}`),
          id: item.id,
          expectedVersion: item.version,
          requiredPullRequests,
          changedServices,
        },
        threadId,
      )).item;
    }
    const current = item.delivery?.scope;
    if (!current || current.confirmedRevision === current.revision) return;
    // The selection can confirm this run's changes, but not another run's pending scope.
    if (
      scope.confirmedRevision !== scope.revision &&
      (scope.requiredPullRequests.some(
        (url) => !items.some((entry) => pullRequestUrlsMatch(entry.url, url)),
      ) ||
        scope.changedServices.some(
          (service) =>
            service.target !== "prod" ||
            !items.some(
              (entry) =>
                pullRequestUrlsMatch(entry.url, service.revision) &&
                entry.repo.releases.includes(service.appkey),
            ),
        ))
    )
      return;
    yield* workItems.mutate(
      {
        type: "confirm_scope",
        commandId: CommandId.make(`release-confirm:${yield* randomUuidV4}`),
        id: item.id,
        expectedVersion: item.version,
        scopeRevision: current.revision,
      },
      threadId,
    );
  });

  return { findIssue, ensureBinding, ensurePr, recordDelivery };
});
