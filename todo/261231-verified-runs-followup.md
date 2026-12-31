# 2026 年 12 月 31 日 Verified Runs 后续演进需求与验收说明

**只有一个开发名额时，建议先做 V1 或 M1。** P0（[PR #873](https://github.com/uiliugang/t3code/pull/873)）已经跑通单仓确定性验证闭环，但日常使用中最突出的两个缺口是「每张卡片仍需手工填验证命令」（V1 解决）和「前后端多仓项目无法直接验证」（M1 解决）。**PR #873 合入 `main` 后，多个 Agent 可以同时开工**，第一批可分别领取 V1、V2、V4、M1。

## 1. 开发范围与并行分工

本次在 [uiliugang/t3code](https://github.com/uiliugang/t3code) 的 P0 Verified Runs 基线上拆分后续演进项，按编号单独开发和验收。每个 Agent 只实现收到的编号。请先读 [AGENTS.md](../AGENTS.md) 和第 2 节，再看第 3 至 5 节对应编号的场景。测试命令从仓库根目录执行，所有任务都按第 6、7 节验证和交付。

### 1.1 为什么这样排优先级

P0 解决了「Agent 假绿」和「宿主独立验证」的核心可信问题，但故意将配置模板、外部交付卡片、多仓库编排和量化优化留到后续。优先级按「高频日常收益」与「依赖关系」排序，各编号在满足前置条件后均可单独选做，无需等上一级全部合入。

| 优先级                         | 可派发项                                                                                                     | 选择依据与代价                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| P1 降低日常门槛并补齐交付闭环  | V1 `t3.json` 预设与 AI 草拟、V2 手机复用已审批规格启动、V3 零上下文独立 Verifier 盲审、V4 外部 Delivery 联动 | 直接放大 P0 使用频率。V1/V2 改动小且风险低；V3 涉及只读隔离线程；V4 涉及外部交付状态机 |
| P1.5 激活多仓库前向预留        | M1 单 Agent 跨多仓 Task Folder 组合验证（L1 分仓 / L2 跨仓契约 / L3 联调 E2E）                               | 覆盖前后端联调主力场景。P0 已预留契约与存储形状，但涉及多仓锁序、端口与服务生命周期    |
| P2 多 Agent 组装与高阶工厂能力 | F1 多 Agent 分仓并行组装门禁、F2 量化优化（Keep-or-Revert）、F3 多路赛马、F4 远端环境 Verified Runs          | 面向复杂任务与跨机协作。F1 强依赖 M1；F2/F3 需严格预算封顶；F4 需跨环境独立审批隔离    |

### 1.2 哪些可以并行开发

下表按涉及的共享模块分组。同一行可以分给不同 Agent，每个编号使用独立分支和工作区。批次用于减少同时修改同一文件的情况。只要下表列出的共享文件已协调好，就能提前开工，无需等同批其他任务结束。

| 建议批次 | 可同时派发的编号 | 分工和衔接                                                                                                        |
| -------- | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| 第一批   | V1、V2、V4、M1   | V1 负责 `t3.json` 预设与草拟，V2 负责手机端一键复用启动，V4 负责解除外部 `delivery` 限制，M1 负责激活多仓验证能力 |
| 第二批   | V3、F4           | V3 接入 `VerificationService` 二阶段只读盲审，F4 打通跨 Linked Environment 的 RPC 路由、远端审批隔离与断线重连    |
| 第三批   | F1、F2、F3       | F1 基于 M1 扩展多 Agent 分仓写入与宿主组装门禁；F2 增加量化指标提取与回滚；F3 增加单任务多路并行验证轨道          |

如果只选了部分编号，直接以 `main` 现有实现为准，不要顺带实现其他编号。若已有其他 Agent 同时开发相关编号，按下表划分修改范围。

| 需要协调的编号    | 共享位置与职责                                                                                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| V1、V2、M1        | [verification.ts](../packages/contracts/src/verification.ts) 与 `verification.inspectProject`：V1 追加 `presets`，M1 追加 `repositories[]`，保持原有 `repository` 字段向后兼容                                                                   |
| V1、M1            | [VerificationForm.tsx](../apps/web/src/components/work-items/VerificationForm.tsx)：V1 负责预设选择与 AI 草拟填充，M1 负责多仓勾选与分仓 `repoKey` 绑定                                                                                          |
| V2、V4、M1        | [WorkItemsScreen.tsx](../apps/mobile/src/features/work-items/WorkItemsScreen.tsx) 与 [VerifiedRun.tsx](../apps/mobile/src/features/work-items/VerifiedRun.tsx)：V2 增加复用已审批规格启动，V4 对齐外部交付展示，M1 增加分仓摘要                  |
| V3、V4、M1、F1-F3 | [VerificationService.ts](../apps/server/src/verification/VerificationService.ts) 与 [VerificationStore.ts](../apps/server/src/verification/VerificationStore.ts)：优先通过状态机阶段与可选配置字段扩展，不破坏既有 `status` / `version` CAS 契约 |
| V4、M1、F1        | [WorkItemService.ts](../apps/server/src/work-items/WorkItemService.ts) 与 [decide.ts](../apps/server/src/work-items/decide.ts)：统一保留共享写锁短事务，不得在 SQLite 事务内执行 Git 或子进程 I/O                                                |
| 全部涉及文案编号  | [apps/web/src/i18n/translations](../apps/web/src/i18n/translations) 与 [apps/mobile/src/i18n/translations](../apps/mobile/src/i18n/translations)：按各自改动重新生成并补齐简体中文，避免冲突覆盖                                                 |

派发时提供本文全文（或仓库路径 `todo/261231-verified-runs-followup.md`）、需求编号、fork 目标分支（默认 `main`，需已合入 PR #873），以及正在并行修改同一模块的编号和分支。下面以 M1 为例。

> 请在 `uiliugang/t3code` 的 `main`（已合入 PR #873）基础上独立开发 `todo/261231-verified-runs-followup.md` 中的 M1。先阅读第 2 节 P0 已落地架构与 4 项前向预留，核对目标分支源码中的 `VerificationSpec`、`CheckpointService` 与 `VerificationWorkspaceMaterializer`。严格遵守第 2.2 节的 6 条架构红线，不破坏单仓行为与旧客户端兼容性。检查第 1.2 节共享位置，按 M1 和第 6 节验证，按第 7 节提交 fork PR 并返回链接、验证提交和未测风险。不要自动合并。

## 2. 已有基线（P0 / PR #873）与不可违背边界

P0 已交付**单仓、单宿主、单执行器**的确定性 Pass/Fail 可验证执行（Verified Runs）闭环。后续所有需求都必须直接建立在以下已落地模块与扩展口之上，禁止另起炉灶。

### 2.1 P0 已落地代码地图与前向预留

| 层级             | 已落地源码位置                                                                                                                                                                                                                                                                                                                                                               | 已有能力与预留边界                                                                                                                                                                                                                                                          |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 共享契约与 RPC   | [verification.ts](../packages/contracts/src/verification.ts)、[workItem.ts](../packages/contracts/src/workItem.ts)、[rpc.ts](../packages/contracts/src/rpc.ts)、[environment.ts](../packages/contracts/src/environment.ts)                                                                                                                                                   | `VerificationSpec.repositories` 与 `VerificationCandidateManifest.repoSnapshots` 已支持 `1..32` 仓；`Check` / 路径规则 / 差异均带 `repoKey`；已注册 12 个 `verification.*` RPC 与 `capabilities.verifiedRuns`                                                               |
| SQLite 持久化    | [230_VerificationRuns.ts](../apps/server/src/persistence/Migrations/230_VerificationRuns.ts)、[VerificationStore.ts](../apps/server/src/verification/VerificationStore.ts)                                                                                                                                                                                                   | 4 张独立表：`verification_command_approvals`（主键含 `repo_identities_hash`）、`verification_runs`（每任务单活跃唯一部分索引）、`verification_attempts`、`verification_resource_cleanups`                                                                                   |
| 纯领域与哈希     | [hash.ts](../apps/server/src/verification/hash.ts)、[scopeGuard.ts](../apps/server/src/verification/scopeGuard.ts)、[decide.ts](../apps/server/src/verification/decide.ts)                                                                                                                                                                                                   | `repoIdentitiesHash` 绑定有序 `(repoKey, repoIdentity)` 映射；`specHash` 排除纯展示名；范围守卫基于原始 `git diff-tree -r --no-renames`；四类原因码隔离                                                                                                                     |
| 审批安全边界     | [VerificationCommandApprovals.ts](../apps/server/src/verification/VerificationCommandApprovals.ts)、[VerificationCommandApprovalWrites.ts](../apps/server/src/verification/VerificationCommandApprovalWrites.ts)、[no-verification-approval-writes.ts](../oxlint-plugin-t3code/rules/no-verification-approval-writes.ts)                                                     | 审批写服务与只读校验物理拆离；Oxlint 规则静态禁止在 `ws.ts` 与装配层之外导入写服务，防 MCP/Agent 越权自批                                                                                                                                                                   |
| 状态机与隔离执行 | [VerificationService.ts](../apps/server/src/verification/VerificationService.ts)、[VerificationExecutor.ts](../apps/server/src/verification/VerificationExecutor.ts)、[VerificationChecks.ts](../apps/server/src/verification/VerificationChecks.ts)、[VerificationWorkspaceMaterializer.ts](../apps/server/src/verification/VerificationWorkspaceMaterializer.ts)           | 独立于 `WorkflowRuntime` / Labs 的轻量 SQLite 状态机与按需 `FiberMap`；`prepareCheckWorkspace` 已返回 `{ rootDir, repoDirsByKey }` 并用 Effect `Scope` 与清理表兜底；单仓限制目前仅在服务端 `inspectProject` / `admit` 与 Materializer 强制                                 |
| 编排隔离与快照   | [managedExecutionThread.ts](../apps/server/src/orchestration-v2/managedExecutionThread.ts)、[Orchestrator.ts](../apps/server/src/orchestration-v2/Orchestrator.ts)、[CheckpointService.ts](../apps/server/src/orchestration-v2/CheckpointService.ts)                                                                                                                         | 验证线程已在 9 处后台服务统一排除；`captureVerificationManifest` / `verifyVerificationManifest` 复用 `withWorkspaceLeases` 锁序并拒绝 `captureIncomplete`、`conversationOnly`、gitlink 与嵌套仓；隐藏 ref 格式为 `refs/t3/verification/<runId>/<repoKeyHash>/attempt-<seq>` |
| 工作项与三端 UI  | [WorkItemService.ts](../apps/server/src/work-items/WorkItemService.ts)、[workItem.ts](../packages/client-runtime/src/workItem.ts)、[VerificationForm.tsx](../apps/web/src/components/work-items/VerificationForm.tsx)、[VerifiedRuns.tsx](../apps/web/src/components/work-items/VerifiedRuns.tsx)、[VerifiedRun.tsx](../apps/mobile/src/features/work-items/VerifiedRun.tsx) | 共享写锁短事务全路径互斥、`review(accept)` 真实 Git 漂移复核与 `verify_only` 重验闭环、Web/Desktop 完整配置与分页日志、Mobile 实时状态与控制、`WorkItemSummary.hasVerificationEvidence` 防历史验证误拦截普通提交                                                            |

### 2.2 所有后续需求必须坚守的 6 条红线

| 边界                     | 硬性要求                                                                                                                                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 宿主权威，人类签批       | Agent 永远无权调用 `VerificationCommandApprovalWrites`、自行宣称通过或跳过人工 `Accept`。任何来自仓库文件或 AI 草拟的命令都必须经人类显式审批                                                                 |
| 独立于 `WorkflowRuntime` | `VerificationService` 继续独立于 `Settings -> Labs -> Workflows` 开关与用户 `.ts` 热重载，数据库无未终结记录时零常驻后台 fiber                                                                                |
| 短事务与锁序纪律         | 严禁在 SQLite 事务内执行 Git、Agent 或子进程 I/O；多仓快照必须复用 `CheckpointService` 的排序租约锁序，杜绝 AB-BA 死锁                                                                                        |
| 严格快照零降级           | 遇到 `captureIncomplete`、`conversationOnly`、未捕获 gitlink、非法符号链接或嵌套仓，一律阻断发绿标                                                                                                            |
| 性能与 Agent 上下文预算  | 严禁把验证投影写回 `work_items.item_json`；列表查询保持分页后批量补齐；修改 MCP 文本不得突破 [AgentContextBudget.test.ts](../apps/server/src/provider/AgentContextBudget.test.ts) 基线；禁止持续重绘 CSS 动画 |
| 兼容与零残留清理         | 旧客户端和旧单仓历史数据必须继续可解码、可展示；新增临时目录、隐藏 ref 或被测服务进程必须纳入持久化清理与进程树回收                                                                                           |

## 3. P1 降低日常门槛并补齐交付闭环

### V1 `t3.json` 声明式验证预设与 AI 辅助草拟（人类审批生效）

扩展 [T3ProjectFileLoader.ts](../apps/server/src/project/T3ProjectFileLoader.ts)、`verification.inspectProject` 和 [VerificationForm.tsx](../apps/web/src/components/work-items/VerificationForm.tsx)，支持从项目 `t3.json` 读取验证预设（`verification.presets`），并新增只读草拟接口（复用 [TextGeneration.ts](../apps/server/src/textGeneration/TextGeneration.ts) 结合 `WorkItem` 描述、约束、验收标准与仓库脚本生成 `VerificationDraft`）。两类来源均只做表单预填，严禁跳过人类审批。

- [ ] 在测试仓库配置含多个合法预设的 `t3.json`（含检查命令、相对目录、超时、输出守卫、保护路径与预算）。打开验证配置可一键切换预设填充表单，但「开始验证运行」仍保持禁用，必须人工点击「批准规格」后才可启动。
- [ ] 修改 `t3.json` 中某条预设命令后重新打开配置，确认无法沿用旧 `specHash` 审批，必须重新批准。`t3.json` 语法或预设字段非法时给出清晰错误提示，且不阻塞手工填写表单。
- [ ] 触发 AI 辅助草拟时，生成结果仅填入编辑态表单并标注待审提示；未配置文本模型、模型超时或输出不合 Schema 时优雅降级，不破坏用户已填内容。静态检查确认草拟逻辑未导入 `VerificationCommandApprovalWrites`。

```sh
./vp test run apps/server/src/verification/VerificationCommandApprovalWrites.test.ts apps/server/src/work-items/WorkItemService.test.ts packages/client-runtime/src/workItem.test.ts
./vp run test:browser:local apps/web/src/components/ChatView.browser.test.tsx
```

### V2 手机端复用已审批规格一键启动 Verified Run

从 [WorkItemsScreen.tsx](../apps/mobile/src/features/work-items/WorkItemsScreen.tsx) 和 [VerifiedRun.tsx](../apps/mobile/src/features/work-items/VerifiedRun.tsx) 接入 `verification.inspectProject` 返回的 `approvedSpecs` 与 `verification.start`。移动端不开放复杂多命令编辑，但允许用户直接选用与当前单仓身份匹配的**已审批规格**、选择执行模型并一键启动 Verified Run。

- [ ] 先在 Web 端对目标单仓批准至少 1 份验证规格。切到手机端打开该项目的待办任务，看到匹配的已审批规格摘要（命令预览、短哈希、审批时间），选择模型后可一键启动并实时收到运行状态更新、暂停/恢复/停止与日志尾部。
- [ ] 当项目没有已审批规格、仅有其他仓库身份的旧审批、规格已被撤销、当前用户缺少 `orchestration:operate` 或 `terminal:operate` 权限、或旧服务端不支持 `verifiedRuns` 时，启动入口禁用或隐藏并给出可理解提示，不发起非法 RPC。
- [ ] 在 Android 真机或模拟器走完选择已审批规格 -> 启动 -> 实时观察 -> 通过验收全流程，核对中英文文案、窄屏截断与触控热区，并执行 `mobile:audit` 无新增高优无障碍问题。

```sh
./vp test run packages/client-runtime/src/workItem.test.ts apps/server/src/auth/RpcAuthorization.test.ts
```

### V3 零上下文只读独立 Verifier 盲审

在 [verification.ts](../packages/contracts/src/verification.ts)、[VerificationService.ts](../apps/server/src/verification/VerificationService.ts) 和 [VerificationExecutor.ts](../apps/server/src/verification/VerificationExecutor.ts) 中增加可选二阶段盲审（`blindReview` 配置纳入 `specHash`）。仅在全部确定性 Check 通过后，宿主基于不可变 `CandidateManifest` 独立拉起一个**零上下文、严格只读**（`readOnlyWorkspace: true`，无写文件与终端修改权限）的 Verifier 运行，仅传入冻结的需求/约束/验收标准、真实 `git diff` 与 Checks 摘要，绝不传入执行器 Agent 的对话历史。

- [ ] 启用盲审时，确定性 Check 失败直接按既有规则返工或停止，绝不启动 Verifier。全部 Check 通过后才进入盲审阶段；Verifier 提出结构化 `fail` 与 findings 时，进入有界返工循环并将 findings 反馈给执行器；Verifier 给出 `pass` 后才写入 verified submission 推进至 `in_review`（仍须人类 `Accept`）。
- [ ] 核实 Verifier 运行在独立只读上下文中：无法修改工作树、无法读取执行器历史对话；检查结束后复核 Agent 工作树未发生变化。Verifier 模型异常、超时或输出不合 Schema 时归类第 3 类基础设施原因码直接 `pause`，不消耗连续代码失败次数。
- [ ] 在盲审阶段分别触发 `pause`、`cancel`、需求规格编辑（`spec_changed`）和进程重启恢复，确认 Verifier 线程被可靠中断收敛，独占索引及时释放，不会将任务卡死在 `stopping` 或运行中状态。

```sh
./vp test run apps/server/src/verification/verificationDomain.test.ts apps/server/src/work-items/WorkItemService.test.ts apps/server/src/orchestration-v2/ThreadManagementService.test.ts
```

### V4 打通外部 Delivery 卡片（GitHub Issue / MEP ONES）

解除 [VerificationService.ts](../apps/server/src/verification/VerificationService.ts)、[WorkItemService.ts](../apps/server/src/work-items/WorkItemService.ts)、[WorkItemsPage.tsx](../apps/web/src/components/work-items/WorkItemsPage.tsx) 与 [WorkItemsScreen.tsx](../apps/mobile/src/features/work-items/WorkItemsScreen.tsx) 对 `item.delivery !== undefined` 的 P0 硬拦截，使单仓 GitHub Issue 和 MEP ONES 交付卡片可使用 Verified Runs，并与既有交付同步（`DeliverySyncReactor`、`requirementGroup`）和平共处。

- [ ] 在绑定单仓 GitHub Issue 和单仓 MEP ONES 的交付卡片上，分别完成「批准规格 -> 启动 Verified Run -> 通过进入 `in_review` -> 改盘触发漂移拦截 -> `verify_only` 重验通过 -> 人工 `Accept`」，确认验收后正常衔接既有 PR / 发布 / 同步阶段，不破坏 `delivery` 状态机与 `requirementGroup` 分组。
- [ ] 验证运行处于活跃、暂停或停止中，以及存在未接受 verified submission 时，外部交付入口的普通 `start_delivery` / 普通 `submit` / `complete_todo` 与 Bot Todo 关联均被服务端互斥规则拒绝；`review(changes)` 退回后恢复普通执行与再次验证路径。
- [ ] 当外部交付卡片绑定多仓库项目且 M1 尚未合入（或项目不满足当前准入条件）时，服务端与三端 UI 仍给出明确的准入拒绝说明，不静默降级为单仓执行。

```sh
./vp test run apps/server/src/work-items/WorkItemService.test.ts packages/client-runtime/src/workItem.test.ts
./vp run test:browser:local apps/web/src/components/ChatView.browser.test.tsx
```

## 4. P1.5 多仓库组合验证（单 Agent 跨多仓 Task Folder）

### M1 激活多仓前向预留，实现单 Agent 跨多仓组合验证

激活第 2.1 节列出的 4 项 P0 前向预留，覆盖前后端全栈等单 Agent 跨多仓开发场景（如 `api/` + `web/` 或主仓 + `--track` 外部仓）。重点改造 [VerificationExecutor.ts](../apps/server/src/verification/VerificationExecutor.ts)、[CheckpointService.ts](../apps/server/src/orchestration-v2/CheckpointService.ts)、[VerificationWorkspaceMaterializer.ts](../apps/server/src/verification/VerificationWorkspaceMaterializer.ts)、[VerificationChecks.ts](../apps/server/src/verification/VerificationChecks.ts) 以及 Web/Desktop/Mobile 的配置与结果展示，同时复用 [WorkspaceProvisioner.ts](../apps/server/src/workspace/WorkspaceProvisioner.ts) 与 [TaskFolders.ts](../apps/server/src/workspace/TaskFolders.ts) 的路径布局计算，但严格屏蔽隐式过滤与可写根目录软链副作用。

- [ ] **多仓准入与冻结基线**：`verification.inspectProject` 返回项目内全部可选仓库及不可选原因，拒绝共享同一 `gitCommonDir` 的多独立 checkout、无 commit 仓、嵌套仓/子模块以及无法提供写入隔离的可写根目录软链布局。启动前冻结用户选中的仓库清单与逐仓精确 `baseCommitSha`（适配 `baseRefByRootId`），计划集合、实际检出集合与最终捕获集合 100% 一致，缺失即失败。
- [ ] **只读依赖仓与原子组合快照**：支持将依赖仓标记为 `readOnly: true`（纳入 `specHash`），任何修改立即判 `protected_path_changed`；`requireChanges: true` 要求至少一个可写仓有真实改动。多仓 `captureVerificationManifest` 按 `withWorkspaceLeases` 排序加锁；模拟第 2 仓捕获失败或 `captureIncomplete`，确认第 1 仓已发 `refs/t3/verification/<runId>/<repoKeyHash>/attempt-<seq>` 被立即回滚或登记清理，绝不发布半成品 Manifest。
- [ ] **组合验证目录与三层 Check 拓扑**：`prepareCheckWorkspace` 依据不可变 `CandidateManifest` 独立检出全部选中仓到受管组合根目录（默认不运行 `worktreeLayout.create/remove`），支持 L1 分仓单测（`repoKey: "api"` / `"web"`）、L2 跨仓契约检查（`repoKey: null`）与 L3 前后端联调 E2E（`repoKey: null`，宿主分配隔离端口段如 `T3_VERIFY_PORT_BASE` 并管理被测服务就绪、进程树归属、超时强杀与崩溃回收）。
- [ ] **漂移、重验与三端展示**：检查期间修改任一仓触发 `workspace_changed` 阻断发绿标或 `Accept`；`verify_only` 固定继承原选中仓集合与原逐仓基线，增删仓须重新发起运行。Web/Desktop 支持勾选目标仓、只读开关与按 `repoKey` / 组合根目录配置检查；Web 与 Mobile 按仓库清晰展示变更、违规路径与检查结果。单仓项目与历史单仓记录 100% 向后兼容。

```sh
./vp test run apps/server/src/verification/VerificationWorkspaceMaterializer.test.ts apps/server/src/verification/verificationDomain.test.ts apps/server/src/orchestration-v2/CheckpointService.test.ts apps/server/src/work-items/WorkItemService.test.ts packages/client-runtime/src/workItem.test.ts
./vp run test:browser:local apps/web/src/components/ChatView.browser.test.tsx
```

## 5. P2 多 Agent 组装与高阶验证能力

### F1 多 Agent 分仓并行与宿主组装联调门禁

在 M1 基础上扩展 [verification.ts](../packages/contracts/src/verification.ts)、[VerificationService.ts](../apps/server/src/verification/VerificationService.ts) 和三端 UI，支持为每个可写 `repoKey` 指定独立执行器（可配置不同模型与分工提示词），严格保持「每仓同一时刻唯一写入者」。

- [ ] 启动双仓双 Agent 并行运行（例如后端 Agent 写 `api`、前端 Agent 写 `web`）：两仓在各自独立 worktree 中并行执行并分别通过各自 L1 检查；单一仓库通过时绝不提前宣告整体需求通过。
- [ ] 全部可写仓通过 L1 后，宿主自动汇总各仓 `candidateCommitSha` 组装统一 `VerificationCandidateManifest`，在干净组合目录运行 L2 跨仓契约与 L3 联调 E2E。L2/L3 失败时将结构化诊断反馈定向派发给相关仓执行器进入下一轮有界返工，总尝试与总截止时间受父运行预算统一封顶。
- [ ] 组合验收通过后，审阅证据逐仓展示 `{ repoKey, branch, baseCommitSha, candidateCommitSha, checkpointRef }`，并支持衔接分仓 PR 创建与类似 [MeituanRelease.ts](../apps/server/src/workflows/MeituanRelease.ts) 的发布前树一致性复核；中途取消或超时能原子收敛全部子执行线程并清理所有临时目录与未引用 ref。

```sh
./vp test run apps/server/src/verification/verificationDomain.test.ts apps/server/src/verification/VerificationWorkspaceMaterializer.test.ts apps/server/src/work-items/WorkItemService.test.ts
```

### F2 量化优化模式（Keep-or-Revert / 指标驱动迭代）

在 [verification.ts](../packages/contracts/src/verification.ts)、[VerificationChecks.ts](../apps/server/src/verification/VerificationChecks.ts) 和 [VerificationService.ts](../apps/server/src/verification/VerificationService.ts) 中新增 `mode: "optimize"`（纳入 `specHash`），支持配置确定性指标提取规则（固定命令 stdout 正则或 JSON 路径提取数值、优化方向 `maximize` / `minimize`、可选目标阈值）及必须全部通过的硬性门槛 Checks。

- [ ] 模拟 3 轮迭代：第 1 轮硬性 Check 全过且指标提升 10% -> 宿主推进 `bestManifest`（Keep）；第 2 轮指标劣化或硬性 Check 失败 -> 宿主通过 `CheckpointService` 自动将执行器工作区回滚至第 1 轮 `bestManifest`（Revert）并把劣化诊断传给第 3 轮；第 3 轮硬性 Check 全过且提升 18% -> 推进为最新 `bestManifest`。
- [ ] 指标无法解析、返回 `NaN` / 无穷大或命令异常时，按环境/指标错误阻断或回滚，绝不覆盖已有 `bestManifest`。触达目标阈值或预算上限且存在有效 `bestManifest` 时，基于 `bestManifest` 生成 verified submission 进入 `in_review`；全程无任何达标迭代则终结为 `failed`。

```sh
./vp test run apps/server/src/verification/verificationDomain.test.ts apps/server/src/work-items/WorkItemService.test.ts
```

### F3 Parallel Tracks 多路赛马与择优验收

支持单张卡片基于同一冻结 `specHash` 与同一原始基线同时启动 `N`（有界上限，如 `2..4`）条隔离验证轨道（各自独立 worktree、独立执行线程与可选不同模型/策略），由单张卡片的父 `VerificationRun` 持有统一互斥锁与全局预算上限。

- [ ] 配置「首个通过即停其余路」策略启动 2 条轨道：A 路先通过宿主确定性验证后，宿主自动向 B 路发出停止信号并等待 B 路线程、子进程与临时目录收敛清理，最终以 A 路不可变快照生成 verified submission 进入 `in_review`。
- [ ] 配置「全跑完择优」策略启动 2 条轨道：两路均通过后在审阅界面并排展示各轨道的变更摘要、检查耗时与差异对比，由人类明确选定 1 条轨道执行防漂移 `Accept`；淘汰轨道的临时资源与未选中 ref 被可靠回收。
- [ ] 任意时刻执行全局取消、修改需求规格或触发总截止时间，全部轨道统一进入 `stopping` 并在全部子执行线程收敛后才释放卡片互斥。

```sh
./vp test run apps/server/src/verification/verificationDomain.test.ts apps/server/src/work-items/WorkItemService.test.ts packages/client-runtime/src/workItem.test.ts
```

### F4 Linked Environment 远端机器 Verified Runs 透传与独立审批

验证并补齐本机 Web / Desktop / Mobile 通过 Linked Environment 连接远端机器（如云端开发机或远端 Mac）时的全套 `verification.*` RPC 路由、权限判定、命令审批隔离、分页日志读取与断线重连体验。

- [ ] 在本机客户端打开远端环境 B 的项目任务，完成 `inspectProject -> approveSpec -> start -> subscribeRun -> getAttemptLog -> pause/resume/cancel -> reverify -> Accept` 全流程。确认所有命令审批仅写入环境 B 的数据库，本地环境 A 不得复用环境 B 的审批记录，同名仓库在不同环境间互不串用。
- [ ] 模拟远端环境断网重连、WebSocket 闪断与客户端刷新，验证运行状态、尝试列表、日志字节游标与执行会话回链均能正确恢复；远端版本较旧未宣告 `capabilities.verifiedRuns` 时优雅隐藏入口并保持旧行为兼容。

```sh
./vp test run apps/server/src/auth/RpcAuthorization.test.ts packages/client-runtime/src/workItem.test.ts apps/server/src/work-items/WorkItemService.test.ts
```

## 6. 开发 Agent 的验收流程

**完成条件为所选编号的全部验收项有证据，相关回归测试通过，且独立双模型只读审查发现的 P0/P1/P2 问题全部清零。** 上面的命令选取了基线已有的回归文件。旧测试通过只能证明其覆盖的行为。按 [测试规范](../docs/internals/15_testing.md) 对缺失场景补充最小复现，记录修改前后的结果。能扩展已有用例时优先扩展。若只做临时复现，在 PR 中附步骤和输出。

| 触发条件                      | 必做验证                                                                                                                                                                                                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 每个编号                      | 运行该项代码块及实际新增或修改的测试，记录通过、失败、跳过数。迭代中对改动文件执行 `./vp run check <实际文件路径>`，推送前运行 `node scripts/check-no-native-windows.ts` 与 `./vp run check:changed`，核实比较范围覆盖待推送差异                                                                                     |
| Web 或桌面共用 UI             | 使用 T3 内置浏览器走一遍真实入口、取消或撤销、漂移重验、失败重试和刷新。检查中英文、窄屏、隐私遮罩（`data-privacy`）与键盘焦点。优先使用 `Replay (dev)`。发现问题后修复并重走受影响路径。桌面独有行为单列验证状态                                                                                                    |
| 手机 UI                       | 按 [移动端开发说明](../docs/internals/13_mobile-development.md) 先运行 `./vp run mobile:install android`，再启动 Metro，在 Android 真机或模拟器走完对应流程并执行 `mobile:audit`。检查中英文、暗色/亮色对比度、返回与重开。原生差异单列 iOS 状态                                                                     |
| 新增或修改文案                | 按 [翻译规范](../docs/internals/14_i18n.md) 在受影响应用目录运行 `vp run i18n:generate`，补齐简体中文，回仓库根运行 `./vp run i18n:check`                                                                                                                                                                            |
| 共享协议、权限或审批          | 核对 Web、手机、桌面、MCP 入口。验证新旧客户端与服务端、无权限拒绝、审批撤销实时阻断与 Oxlint `t3code/no-verification-approval-writes` 规则。增加可编辑服务端设置时声明备份策略并运行 `./vp test run packages/client-runtime/src/settingsTransfer.test.ts`                                                           |
| 数据库变更                    | 先查 [迁移注册表](../apps/server/src/persistence/Migrations.ts)。P0 已占用 [230_VerificationRuns.ts](../apps/server/src/persistence/Migrations/230_VerificationRuns.ts)，新迁移按目标分支顺延，同步更新 `reconcileV2PreviewMigration.test.ts`，并运行 `./vp test run apps/server/src/persistence/Migrations.test.ts` |
| 修改模型可见的 MCP 描述或参数 | 先读 [评测说明](../evals/README.md)，运行 `./vp test run apps/server/src/provider/AgentContextBudget.test.ts` 确保不超 `main` 上下文预算，并按需执行对应评测                                                                                                                                                         |

故障注入只使用隔离实例（如 `--home-dir` 独立目录）、模拟凭据和测试仓库。不得用正在工作的 `~/.t3/userdata` 做升级、断网或崩溃测试。不要通过进程名批量停止服务。未运行的场景写明原因和剩余风险，不能标为通过。

## 7. GitHub PR 提交与附件

目标为 [uiliugang/t3code](https://github.com/uiliugang/t3code) 的目标分支，默认 `main`。按一次派发的范围提交一个 PR。分支名使用 ASCII kebab-case，提交和 PR 标题保留 conventional commit 前缀并用简体中文描述结果，例如 `feat(verification): 支持多仓库组合验证与三层检查拓扑`。

### 7.1 上传哪些证据

| 情况                         | 在 GitHub PR 中提供的内容                                                                                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 每个 PR                      | 需求编号、基线与验证 HEAD、复现步骤、实现差异、逐项验收结果、实际测试命令与结果、双模型独立审查清零结论、未测范围和回退办法                                          |
| 涉及 UI                      | 按端上传相同场景、相同尺寸的修改前后截图，在正文并排标注。新入口的修改前截图展示原页面。涉及交互时序或状态流转时补短录屏，例如多仓验证从启动、失败返工到通过的全过程 |
| 涉及状态机、恢复、权限或迁移 | 附脱敏事件顺序、测试输出或 CI 链接。恢复类列出崩溃阶段与收敛后状态；多仓或清理类列出 ref / 临时目录归零证明；迁移类列出升级前后版本与数据校验结果                    |
| 截图或上传失败               | 可跳过失败的附件，在正文说明失败环节、已完成的实际验收和替代证据。可用素材留在本地仓库外。截图失败不免除真实客户端验收                                               |

图片和视频上传到 GitHub 后嵌入或链接到 PR。不要将 PR 专用素材提交进仓库。上传前遮盖密钥、令牌、配对链接、私人对话、内部地址和用户路径。日志只截取能证明结果的片段。

### 7.2 可直接填写的 PR 正文

沿用 [仓库模板](../.github/pull_request_template.md) 的标题。将方括号内容替换为实际结果，按验收项和测试命令逐行补充。

```markdown
## Problem

[需求编号和用户遇到的问题。列出环境、复现步骤、预期与实际结果。]

## Change

[用户现在可以完成的操作。说明复用的 P0 Verified Runs 能力、涉及模块及有意保留的边界。]

## Scope

[需求编号（如 M1）或已有 Issue 链接、影响端与入口、权限和兼容性、明确排除的范围、剩余风险与回退办法。]

## Verification

基线为 [base SHA]，验证提交为 [HEAD SHA]。测试环境为 [系统、设备、连接模式、Provider]。

| 验收项       | 操作与预期   | 实际结果       | 证据链接               |
| ------------ | ------------ | -------------- | ---------------------- |
| [编号及场景] | [步骤和期望] | [观察到的状态] | [截图、录屏或脱敏输出] |

| 实际命令             | 通过 / 失败 / 跳过 | 说明                 |
| -------------------- | ------------------ | -------------------- |
| [定向测试或检查命令] | [实际统计或退出码] | [关键断言或 CI 链接] |

| 客户端     | 修改前        | 修改后        | 交互录屏           |
| ---------- | ------------- | ------------- | ------------------ |
| [端和场景] | [GitHub 图片] | [GitHub 图片] | [视频链接或不适用] |

独立审查结果为 [两个不同强审查模型的复审结论、修复与清零情况]。
未验证项及证据缺口为 [原因、影响和替代证据]。

开发模型为 [实际模型]，运行工具为 [实际 harness]。
```

提交后关联 PR，使用 `watch_pull_request` 跟踪最新提交的 CI 和审查结果。修复后更新同一 PR 的验证 SHA 与证据。向派发人返回 PR 链接、最新提交、检查结果和仍需确认的风险，保留人工合并。
