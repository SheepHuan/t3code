import type { BotMemoryKind, BotMemoryScopeKind, BotMemoryTrust } from "@t3tools/contracts";

export type EvalCategory =
  | "single_hop_recall"
  | "cjk_and_code_tokens"
  | "scope_isolation"
  | "knowledge_update"
  | "abstention_negative"
  | "lesson_and_handoff"
  | "semantic_paraphrase_stress"
  | "ood_zero_overlap";

export interface SeedMemory {
  readonly key: string;
  readonly scopeKind: BotMemoryScopeKind;
  readonly scopeKey: string;
  readonly kind: BotMemoryKind;
  readonly summary: string;
  readonly detail?: string;
  readonly trust?: BotMemoryTrust;
  readonly pinned?: boolean;
  readonly ageDays?: number;
  readonly supersededByKey?: string;
}

export interface EvalQueryCase {
  readonly id: string;
  readonly category: EvalCategory;
  readonly description: string;
  readonly query: string;
  readonly repositoryKey?: string;
  readonly tagIds?: ReadonlyArray<string>;
  readonly expectedKeys: ReadonlyArray<string>;
  readonly forbiddenKeys?: ReadonlyArray<string>;
  readonly expectEmpty?: boolean;
}

export const REPO_T3CODE = "github.com/acme/t3code";
export const REPO_PAYMENTS = "github.com/acme/payments-api";
export const REPO_MOBILE_SDK = "github.com/acme/mobile-sdk";
export const TAG_T3_CORE = "tag:t3-core";
export const TAG_MOBILE = "tag:mobile";
export const TAG_INFRA = "tag:infra";

/**
 * 32 realistic bilingual memories spanning global, 3 repositories, 3 tags, and local env,
 * including superseded facts, noisy episodes (which would push durable notes past legacy 4KB truncation),
 * and concrete engineering lessons modeled after LoCoMo / LongMemEval + real T3 Code Bot usage.
 */
export const SEED_MEMORIES: ReadonlyArray<SeedMemory> = [
  // Noisy historical episodes added early (simulate legacy MEMORY.md head bloat pushing new notes past 4KB!)
  ...Array.from({ length: 14 }, (_, idx) => ({
    key: `noise_ep_${idx + 1}`,
    scopeKind: "global" as const,
    scopeKey: "global",
    kind: "episode" as const,
    summary: `历史巡检快照 #${idx + 1}：例行检查 PR #${600 + idx} CI 构建日志与临时状态同步记录（已归档上下文，填充约三百字冗余日志模拟旧版 MEMORY.md 头部膨胀场景，${"状态正常并继续等待下一轮调度。".repeat(8)}）`,
    trust: "bot_observed" as const,
    ageDays: 35 + idx,
  })),

  // Global preferences & updates (Knowledge Update dimension)
  {
    key: "pref_zh_pr",
    scopeKind: "global",
    scopeKey: "global",
    kind: "preference",
    summary: "所有 PR 标题、正文与提交信息默认使用简体中文，保留 conventional commit 前缀",
    trust: "user_explicit",
    pinned: true,
  },
  {
    key: "pref_pkg_old",
    scopeKind: "global",
    scopeKey: "global",
    kind: "preference",
    summary: "前端仓库依赖安装和脚本统一使用 npm install 与 npm run",
    trust: "bot_observed",
    ageDays: 40,
    supersededByKey: "pref_pkg_new",
  },
  {
    key: "pref_pkg_new",
    scopeKind: "global",
    scopeKey: "global",
    kind: "preference",
    summary: "前端仓库依赖安装改用 vp i，校验变更统一执行 vp run check:changed，不再使用 npm",
    trust: "user_correction",
    ageDays: 1,
  },
  {
    key: "pref_nightly_no_restart",
    scopeKind: "global",
    scopeKey: "global",
    kind: "preference",
    summary:
      "Nightly 发布完成后仅核对 17 项产物与 nightly.json，除非用户明确要求否则不要自动重启升级本机 Desktop 应用",
    trust: "user_explicit",
    pinned: true,
  },
  {
    key: "pref_html_mockup",
    scopeKind: "global",
    scopeKey: "global",
    kind: "preference",
    summary: "UI 方案评审优先通过 html_preview 呈现视觉对比与数据图表，不要只贴纯文本描述",
    trust: "user_explicit",
  },

  // Tag-level memories
  {
    key: "tag_t3_ponytail",
    scopeKind: "tag",
    scopeKey: TAG_T3_CORE,
    kind: "lesson",
    summary:
      "T3code 标签下每个开发线程完成后必须先跑独立 $ponytail-review 并达到 0 P2+，之后才能进入实测验收",
    trust: "user_explicit",
  },
  {
    key: "tag_mobile_serial_sim",
    scopeKind: "tag",
    scopeKey: TAG_MOBILE,
    kind: "lesson",
    summary:
      "移动端实测遵循串行独占原则：同一时刻只允许 1 个线程占用 Android 模拟器 Pixel_API_36 或 preview 浏览器",
    trust: "user_explicit",
  },
  {
    key: "tag_infra_bluegreen",
    scopeKind: "tag",
    scopeKey: TAG_INFRA,
    kind: "lesson",
    summary: "基础设施网关服务禁止 rolling update，生产变更必须采用蓝绿部署并在灰度观察 15 分钟",
    trust: "lane_outcome",
  },

  // Repo-level memories: t3code
  {
    key: "repo_t3_vp_check",
    scopeKind: "repo",
    scopeKey: REPO_T3CODE,
    kind: "lesson",
    summary:
      "t3code 仓库不可直接跑 vp check 或 vp lint（会报 unknown effecttsgo plugin），必须用 vp run check <paths>",
    detail: "Only scripts/check loads the Effect build of Oxlint.",
    trust: "lane_outcome",
  },
  {
    key: "repo_t3_mcp_budget",
    scopeKind: "repo",
    scopeKey: REPO_T3CODE,
    kind: "lesson",
    summary:
      "给 t3code 新增仅 Bot 使用的 MCP 工具必须标注 botCallersOnly，避免撑爆 AgentContextBudget.test.ts 的 mcpToolListJsonBytes 门禁",
    trust: "lane_outcome",
  },
  {
    key: "repo_t3_i18n",
    scopeKind: "repo",
    scopeKey: REPO_T3CODE,
    kind: "fact",
    summary:
      "t3code 修改 Web 或 Mobile 界面文案后需分别运行 vp run i18n:generate 补齐 zh.json 译文并用 vp run i18n:check 校验",
    trust: "user_explicit",
  },
  {
    key: "repo_t3_browser_test",
    scopeKind: "repo",
    scopeKey: REPO_T3CODE,
    kind: "lesson",
    summary:
      "t3code 本地运行浏览器测试应使用 vp run test:browser:local 并确保组件测试使用 await using screen = await render(...)",
    trust: "lane_outcome",
  },

  // Repo-level memories: payments-api (for strict scope isolation tests!)
  {
    key: "repo_pay_db_old",
    scopeKind: "repo",
    scopeKey: REPO_PAYMENTS,
    kind: "fact",
    summary: "payments-api 集成测试使用本地 MySQL 5.7 容器端口 3306",
    trust: "bot_observed",
    ageDays: 60,
    supersededByKey: "repo_pay_db_new",
  },
  {
    key: "repo_pay_db_new",
    scopeKind: "repo",
    scopeKey: REPO_PAYMENTS,
    kind: "fact",
    summary: "payments-api 集成测试已迁移到 PostgreSQL 16（端口 5433），禁止再连旧 MySQL 3306",
    trust: "user_correction",
    ageDays: 2,
  },
  {
    key: "repo_pay_idempotency",
    scopeKind: "repo",
    scopeKey: REPO_PAYMENTS,
    kind: "lesson",
    summary: "payments-api 扣款接口所有单测必须验证重复 idempotencyKey 幂等重放不会双扣",
    trust: "lane_outcome",
  },

  // Repo-level memories: mobile-sdk
  {
    key: "repo_sdk_proguard",
    scopeKind: "repo",
    scopeKey: REPO_MOBILE_SDK,
    kind: "lesson",
    summary:
      "mobile-sdk 发布 Android AAR 前必须验证 R8 ProGuard keep 规则，防止 JNI 回调类被混淆裁剪",
    trust: "lane_outcome",
  },

  // Local environment memory
  {
    key: "env_local_proxy",
    scopeKind: "env",
    scopeKey: "env:eval-host",
    kind: "fact",
    summary:
      "本机开发代理端口为 127.0.0.1:7890，Android 模拟器需通过 adb reverse 转发 8081 Metro 端口",
    trust: "user_explicit",
  },
  // Aged pinned episode (tests pinned anti-decay survival at 180+ days)
  {
    key: "pinned_old_episode",
    scopeKind: "repo",
    scopeKey: REPO_T3CODE,
    kind: "episode",
    summary:
      "Q3 性能基线专项已锁定首屏冷启动预算 <= 600ms，回归排查记录保留在 perf-baseline-q3 归档",
    trust: "user_explicit",
    pinned: true,
    ageDays: 200,
  },
];

/**
 * 8 bilingual zero-lexical-overlap memories for evaluating Route B hybrid semantic recall.
 * Paired with OOD_EVAL_CASES where sparse FTS5+CJK has 0% overlap.
 */
export const OOD_SEED_MEMORIES: ReadonlyArray<SeedMemory> = [
  {
    key: "ood_pet_dog",
    scopeKind: "global",
    scopeKey: "global",
    kind: "fact",
    summary: "用户养了一只叫豆包的柴犬，周末常去奥森公园遛狗",
    trust: "user_explicit",
  },
  {
    key: "ood_arch_meeting",
    scopeKind: "global",
    scopeKey: "global",
    kind: "preference",
    summary: "每周三下午三点固定开架构评审会，需提前半小时发议程卡片",
    trust: "user_explicit",
  },
  {
    key: "ood_cors_preflight",
    scopeKind: "repo",
    scopeKey: REPO_PAYMENTS,
    kind: "lesson",
    summary:
      "网关返回 204 时必须显式带上 Access-Control-Allow-Headers，否则浏览器 OPTIONS 预检被拦截",
    trust: "lane_outcome",
  },
  {
    key: "ood_sqlite_busy",
    scopeKind: "repo",
    scopeKey: REPO_T3CODE,
    kind: "lesson",
    summary: "并发写入状态库遇到锁竞争时应开启 WAL 模式并设置 busy_timeout=5000",
    trust: "lane_outcome",
  },
  {
    key: "ood_electron_abi",
    scopeKind: "repo",
    scopeKey: REPO_T3CODE,
    kind: "lesson",
    summary: "升级桌面端主进程版本后需要执行 electron-rebuild 重新编译原生 SQLite 扩展",
    trust: "lane_outcome",
  },
  {
    key: "ood_stack_traces",
    scopeKind: "global",
    scopeKey: "global",
    kind: "preference",
    summary: "面向终端用户的报错弹窗只给可执行提示，严禁直接暴露内部调用栈和文件路径",
    trust: "user_explicit",
  },
  {
    key: "ood_travel_pref",
    scopeKind: "global",
    scopeKey: "global",
    kind: "preference",
    summary: "出差偏好安静的商务酒店，早晨需要无糖美式咖啡",
    trust: "user_explicit",
  },
  {
    key: "ood_cron_jitter",
    scopeKind: "tag",
    scopeKey: TAG_INFRA,
    kind: "lesson",
    summary: "周期性同步任务必须叠加随机抖动偏移，避免整点集群并发雪崩",
    trust: "lane_outcome",
  },
];

export const EVAL_CASES: ReadonlyArray<EvalQueryCase> = [
  // 1. Single-hop recall (including entries that sit AFTER 4KB in legacy MEMORY.md!)
  {
    id: "recall-pr-chinese",
    category: "single_hop_recall",
    description: "Recalls global Chinese PR & commit language preference",
    query: "创建 PR 的标题和提交信息用什么语言",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["pref_zh_pr"],
  },
  {
    id: "recall-nightly-restart",
    category: "single_hop_recall",
    description: "Recalls not auto-restarting local Desktop after nightly release",
    query: "Nightly 发版完成后要不要自动重启升级本机 Desktop",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["pref_nightly_no_restart"],
  },
  {
    id: "recall-html-mockup",
    category: "single_hop_recall",
    description: "Recalls html_preview UI proposal preference",
    query: "UI 方案评审怎么展示视觉对比",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["pref_html_mockup"],
  },
  {
    id: "recall-local-proxy",
    category: "single_hop_recall",
    description: "Recalls local host proxy & adb reverse setup",
    query: "本机代理端口和 adb reverse 怎么配",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["env_local_proxy"],
  },

  // 2. CJK 2-char words & short ASCII / code identifiers
  {
    id: "cjk-2char-unit-test-pay",
    category: "cjk_and_code_tokens",
    description:
      "2-char CJK '单测' matches payments-api idempotency rule without leaking other repos",
    query: "单测 幂等",
    repositoryKey: REPO_PAYMENTS,
    expectedKeys: ["repo_pay_idempotency"],
    forbiddenKeys: ["repo_t3_vp_check", "repo_sdk_proguard"],
  },
  {
    id: "code-vp-check-plugin",
    category: "cjk_and_code_tokens",
    description: "Code identifier query 'vp check effecttsgo' hits t3code check command lesson",
    query: "vp check 报错 effecttsgo plugin 怎么办",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["repo_t3_vp_check"],
  },
  {
    id: "code-mcp-budget",
    category: "cjk_and_code_tokens",
    description: "Identifier query 'MCP AgentContextBudget' hits botCallersOnly lesson",
    query: "新增 MCP 工具 AgentContextBudget 字节超限",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["repo_t3_mcp_budget"],
  },
  {
    id: "code-i18n-check",
    category: "cjk_and_code_tokens",
    description: "Short token 'i18n' + 'zh.json' hits translation workflow",
    query: "改了文案怎么更新 i18n zh.json",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["repo_t3_i18n"],
  },
  {
    id: "code-r8-proguard",
    category: "cjk_and_code_tokens",
    description: "Short token 'R8' + 'AAR' hits mobile-sdk proguard lesson",
    query: "Android AAR R8 混淆 JNI",
    repositoryKey: REPO_MOBILE_SDK,
    tagIds: [TAG_MOBILE],
    expectedKeys: ["repo_sdk_proguard"],
    forbiddenKeys: ["repo_pay_idempotency"],
  },
  {
    id: "code-short-ascii-r8-only",
    category: "cjk_and_code_tokens",
    description:
      "Pure 2-char engineering ASCII token 'R8' recalls mobile-sdk ProGuard rule via FTS5",
    query: "R8",
    repositoryKey: REPO_MOBILE_SDK,
    tagIds: [TAG_MOBILE],
    expectedKeys: ["repo_sdk_proguard"],
    forbiddenKeys: ["repo_pay_idempotency"],
  },
  {
    id: "code-short-ascii-vp-only",
    category: "cjk_and_code_tokens",
    description:
      "Pure 2-char engineering ASCII token 'vp' recalls t3code check/install rules via FTS5",
    query: "vp",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["repo_t3_vp_check"],
    forbiddenKeys: ["repo_pay_idempotency", "repo_sdk_proguard"],
  },

  // 3. Strict scope isolation (Project & Tag boundaries)
  {
    id: "scope-t3code-no-payments-leak",
    category: "scope_isolation",
    description: "Querying '集成测试 数据库' inside t3code must NOT leak payments-api DB rules",
    query: "集成测试 PostgreSQL MySQL 扣款",
    repositoryKey: REPO_T3CODE,
    tagIds: [TAG_T3_CORE],
    expectedKeys: [],
    forbiddenKeys: ["repo_pay_db_new", "repo_pay_db_old", "repo_pay_idempotency"],
    expectEmpty: true,
  },
  {
    id: "scope-payments-no-t3code-leak",
    category: "scope_isolation",
    description: "Querying 'MCP budget i18n' inside payments-api must NOT leak t3code rules",
    query: "MCP AgentContextBudget i18n zh.json",
    repositoryKey: REPO_PAYMENTS,
    tagIds: [TAG_INFRA],
    expectedKeys: [],
    forbiddenKeys: ["repo_t3_mcp_budget", "repo_t3_i18n", "repo_t3_vp_check"],
    expectEmpty: true,
  },
  {
    id: "scope-tag-shared-mobile",
    category: "scope_isolation",
    description:
      "Tag memory for Mobile is recalled across both t3code and mobile-sdk when tagged Mobile",
    query: "Pixel_API_36 Android 模拟器 并发占用",
    repositoryKey: REPO_MOBILE_SDK,
    tagIds: [TAG_MOBILE],
    expectedKeys: ["tag_mobile_serial_sim"],
    forbiddenKeys: ["tag_infra_bluegreen", "repo_t3_vp_check"],
  },
  {
    id: "scope-tag-t3-ponytail",
    category: "scope_isolation",
    description: "Tag memory for T3code recalls ponytail-review 0 P2+ gate",
    query: "开发完成后 ponytail-review 验收门禁是什么",
    repositoryKey: REPO_T3CODE,
    tagIds: [TAG_T3_CORE],
    expectedKeys: ["tag_t3_ponytail"],
    forbiddenKeys: ["tag_infra_bluegreen"],
  },
  {
    id: "scope-tag-infra-bluegreen",
    category: "scope_isolation",
    description: "Infra tag recalls blue-green deployment rule for payments-api",
    query: "网关服务生产发布用 rolling update 还是蓝绿部署",
    repositoryKey: REPO_PAYMENTS,
    tagIds: [TAG_INFRA],
    expectedKeys: ["tag_infra_bluegreen"],
    forbiddenKeys: ["tag_mobile_serial_sim"],
  },

  // 4. Knowledge update / supersession (LongMemEval core dimension)
  {
    id: "update-pkg-manager",
    category: "knowledge_update",
    description: "After superseding npm -> vp/pnpm, query must return ONLY the updated rule",
    query: "前端仓库依赖安装用什么包管理命令",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["pref_pkg_new"],
    forbiddenKeys: ["pref_pkg_old"],
  },
  {
    id: "update-payments-db",
    category: "knowledge_update",
    description: "After superseding MySQL -> PostgreSQL 16, query must return ONLY PostgreSQL 16",
    query: "payments-api 集成测试连哪个数据库端口",
    repositoryKey: REPO_PAYMENTS,
    expectedKeys: ["repo_pay_db_new"],
    forbiddenKeys: ["repo_pay_db_old"],
  },

  // 5. Abstention / negative rejection (anti-bloat!)
  {
    id: "abstain-lunch",
    category: "abstention_negative",
    description: "Casual unrelated chat must abstain with 0 memories",
    query: "明天北京天气怎么样需要带伞吗",
    repositoryKey: REPO_T3CODE,
    tagIds: [TAG_T3_CORE],
    expectedKeys: [],
    expectEmpty: true,
  },
  {
    id: "abstain-generic-math",
    category: "abstention_negative",
    description: "Generic algorithm question must abstain with 0 memories",
    query: "快速排序和归并排序的时间复杂度区别",
    repositoryKey: REPO_T3CODE,
    expectedKeys: [],
    expectEmpty: true,
  },
  {
    id: "abstain-short-ack",
    category: "abstention_negative",
    description: "Short acknowledgement must abstain with 0 memories",
    query: "好的收到谢谢",
    repositoryKey: REPO_T3CODE,
    expectedKeys: [],
    expectEmpty: true,
  },
  {
    id: "abstain-entity-mismatch-port",
    category: "abstention_negative",
    description:
      "Entity-level abstention: querying nonexistent port 9999 must not falsely match proxy port 7890",
    query: "local proxy port 9999 configuration",
    repositoryKey: REPO_T3CODE,
    expectedKeys: [],
    expectEmpty: true,
  },
  {
    id: "abstain-entity-mismatch-object",
    category: "abstention_negative",
    description:
      "Entity-level abstention: querying unmentioned entity 'hamster' must abstain cleanly",
    query: "What is the name of my hamster?",
    repositoryKey: REPO_T3CODE,
    expectedKeys: [],
    expectEmpty: true,
  },
  {
    id: "recall-pinned-aged-episode",
    category: "single_hop_recall",
    description:
      "Pinned 200-day-old episode stays exempt from recency decay and remains searchable",
    query: "perf-baseline-q3 首屏冷启动预算",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["pinned_old_episode"],
  },

  // 6. Lesson & Handoff recall
  {
    id: "lesson-browser-test",
    category: "lesson_and_handoff",
    description:
      "Launching a web browser test thread recalls test:browser:local & await using render",
    query: "修完 Web 组件后本地怎么跑浏览器测试 render",
    repositoryKey: REPO_T3CODE,
    tagIds: [TAG_T3_CORE],
    expectedKeys: ["repo_t3_browser_test"],
  },

  // 7. Semantic paraphrase / cross-language stress cases (measures FTS5+CJK lexical ceiling)
  {
    id: "stress-cross-lang-pr",
    category: "semantic_paraphrase_stress",
    description: "English query asking about pull request language rule stored in Chinese",
    query: "what language should pull request descriptions be written in",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["pref_zh_pr"],
  },
  {
    id: "stress-synonym-pkg",
    category: "semantic_paraphrase_stress",
    description: "Colloquial paraphrase '装依赖包' without exact 'vp/pnpm/npm' tokens",
    query: "新拉的代码怎么装依赖包和做变更校验",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["pref_pkg_new"],
    forbiddenKeys: ["pref_pkg_old"],
  },
  {
    id: "stress-synonym-deploy",
    category: "semantic_paraphrase_stress",
    description: "Indirect phrasing '上线切流策略' for blue-green deployment lesson",
    query: "线上服务发布切流策略有什么避坑要求",
    repositoryKey: REPO_PAYMENTS,
    tagIds: [TAG_INFRA],
    expectedKeys: ["tag_infra_bluegreen"],
  },
  {
    id: "stress-cross-lang-simulator",
    category: "semantic_paraphrase_stress",
    description: "English phrasing 'parallel emulator testing' for Chinese serial simulator rule",
    query: "can two agents run android emulator tests in parallel",
    repositoryKey: REPO_MOBILE_SDK,
    tagIds: [TAG_MOBILE],
    expectedKeys: ["tag_mobile_serial_sim"],
  },
  {
    id: "stress-synonym-double-charge",
    category: "semantic_paraphrase_stress",
    description: "Colloquial '重复扣费' without exact 'idempotencyKey' or '双扣'",
    query: "支付接口重试时怎么防止重复扣费",
    repositoryKey: REPO_PAYMENTS,
    expectedKeys: ["repo_pay_idempotency"],
  },
  {
    id: "stress-synonym-obfuscation",
    category: "semantic_paraphrase_stress",
    description:
      "English query 'native callback crash after release minification' for R8 ProGuard rule",
    query: "native callback crash after release minification",
    repositoryKey: REPO_MOBILE_SDK,
    tagIds: [TAG_MOBILE],
    expectedKeys: ["repo_sdk_proguard"],
  },
];

export const OOD_EVAL_CASES: ReadonlyArray<EvalQueryCase> = [
  {
    id: "ood-pet-dog",
    category: "ood_zero_overlap",
    description: "Cross-lingual zero-overlap query for pet dog name",
    query: "what is the name of the user's pet dog",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["ood_pet_dog"],
  },
  {
    id: "ood-arch-meeting",
    category: "ood_zero_overlap",
    description: "Cross-lingual zero-overlap query for recurring architecture review",
    query: "when is the weekly engineering design sync scheduled",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["ood_arch_meeting"],
  },
  {
    id: "ood-cors-preflight",
    category: "ood_zero_overlap",
    description: "Zero-overlap query for CORS preflight headers lesson in payments-api",
    query: "cross-origin PUT request blocked by frontend security policy",
    repositoryKey: REPO_PAYMENTS,
    expectedKeys: ["ood_cors_preflight"],
    forbiddenKeys: ["ood_sqlite_busy", "ood_electron_abi"],
  },
  {
    id: "ood-sqlite-busy",
    category: "ood_zero_overlap",
    description: "Zero-overlap query for SQLITE_BUSY locking mitigation in t3code",
    query: "database locked error under heavy concurrent writes",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["ood_sqlite_busy"],
    forbiddenKeys: ["ood_cors_preflight"],
  },
  {
    id: "ood-electron-abi",
    category: "ood_zero_overlap",
    description: "Zero-overlap query for Electron native ABI rebuild lesson",
    query: "NODE_MODULE_VERSION mismatch crash right after app upgrade",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["ood_electron_abi"],
    forbiddenKeys: ["ood_cors_preflight"],
  },
  {
    id: "ood-stack-traces",
    category: "ood_zero_overlap",
    description: "Cross-lingual zero-overlap query for user-facing error dialog rule",
    query: "should raw tracebacks appear inside customer alert modals",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["ood_stack_traces"],
  },
  {
    id: "ood-travel-pref",
    category: "ood_zero_overlap",
    description: "Cross-lingual zero-overlap query for hotel & coffee preference",
    query: "morning beverage and lodging preference for business trips",
    repositoryKey: REPO_T3CODE,
    expectedKeys: ["ood_travel_pref"],
  },
  {
    id: "ood-cron-jitter",
    category: "ood_zero_overlap",
    description: "Cross-lingual zero-overlap query for cron jitter lesson under infra tag",
    query: "how to avoid thundering herd spikes at top of the hour",
    repositoryKey: REPO_PAYMENTS,
    tagIds: [TAG_INFRA],
    expectedKeys: ["ood_cron_jitter"],
    forbiddenKeys: ["ood_sqlite_busy"],
  },
];
