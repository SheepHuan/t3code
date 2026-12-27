import {
  BOT_MEMORY_DETAIL_MAX_CHARS,
  BOT_MEMORY_HANDOFF_MAX_CHARS,
  BOT_MEMORY_PINNED_BUDGET_CHARS,
  BOT_MEMORY_SUMMARY_MAX_CHARS,
  type BotMemoryCompactItem,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryScopeKind,
  type BotMemorySummarySnapshot,
  type BotMemoryTrust,
  effectiveBotName,
} from "@t3tools/contracts";

import { cjkSearchPairs } from "../orchestration-v2/messageSearchIndex.ts";

const MS_PER_DAY = 86_400_000;

const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_./:-]{0,63}/gi;
const CJK_RUN_RE =
  /[\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fc-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+/g;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "not",
  "but",
  "you",
  "your",
  "please",
  "can",
  "could",
  "would",
  "should",
  "about",
  "into",
  "onto",
  "when",
  "what",
  "how",
  "why",
  "where",
  "who",
  "which",
  "will",
  "shall",
  "may",
  "might",
  "did",
  "does",
  "do",
  "is",
  "in",
  "on",
  "at",
  "to",
  "of",
  "by",
  "as",
  "or",
  "an",
  "be",
  "been",
  "being",
  "my",
  "me",
  "we",
  "our",
  "they",
  "them",
  "their",
  "he",
  "she",
  "his",
  "her",
  "it",
  "its",
  "there",
  "here",
  "some",
  "any",
  "all",
  "very",
  "just",
  "also",
  "than",
  "then",
  "written",
  "thing",
  "things",
  "something",
  "anything",
  "really",
  "actually",
]);

const CJK_QUERY_NOISE_RE =
  /有什么|有没有|是什么|怎么样|怎么办|为什么|有哪些|什么时候|是不是|能不能|要不要|可以吗|需要吗|请问|帮我|告诉我|一下|怎么|什么|如何|哪些|哪个|以及|或者|还是|吗|呢|啊|吧|的|了|着/g;

/**
 * Curated bilingual software-engineering concept groups for zero-embedding query expansion.
 * Terms in the same group expand as one concept unit (discounted vs. literal matches),
 * bridging English/Chinese terminology and common engineering paraphrases at <1ms / $0.
 */
const BILINGUAL_CONCEPT_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  ["pr", "pull request", "merge request", "mr", "拉取请求"],
  ["commit", "commit message", "提交", "提交信息"],
  ["description", "body", "copy", "正文", "描述", "文案"],
  ["title", "heading", "标题"],
  ["review", "code review", "cr", "审查", "评审", "验收"],
  ["branch", "worktree", "分支", "工作树"],
  ["language", "locale", "语言", "中文", "简体中文", "英文", "翻译", "i18n"],
  ["package", "dependency", "dependencies", "pkg", "依赖", "包管理", "依赖包", "装包"],
  ["install", "安装", "装依赖"],
  ["lint", "format", "typecheck", "check", "校验", "检查", "静态检查"],
  ["build", "compile", "bundle", "构建", "编译", "打包"],
  ["test", "tests", "testing", "unittest", "spec", "e2e", "测试", "单测", "实测", "集成测试"],
  ["emulator", "simulator", "avd", "模拟器", "仿真器"],
  ["parallel", "concurrent", "concurrency", "serial", "exclusive", "并发", "并行", "串行", "独占"],
  ["browser", "playwright", "chromium", "preview", "浏览器"],
  ["mobile", "移动端"],
  [
    "minification",
    "minify",
    "obfuscation",
    "obfuscate",
    "shrink",
    "proguard",
    "r8",
    "混淆",
    "裁剪",
    "压缩",
  ],
  ["native", "jni", "ndk", "原生"],
  ["callback", "callbacks", "回调"],
  ["crash", "exception", "panic", "报错", "崩溃", "异常"],
  ["deploy", "deployment", "release", "rollout", "publish", "发布", "上线", "部署", "发版"],
  ["canary", "bluegreen", "blue-green", "rolling", "traffic", "切流", "灰度", "蓝绿", "滚动"],
  ["production", "prod", "线上", "生产"],
  ["restart", "reboot", "upgrade", "重启", "升级"],
  ["gateway", "proxy", "reverse", "forward", "port", "网关", "代理", "端口", "转发"],
  ["database", "db", "数据库"],
  [
    "idempotency",
    "idempotent",
    "dedupe",
    "duplicate",
    "retry",
    "幂等",
    "防重",
    "重复",
    "重试",
    "双扣",
  ],
  ["payment", "charge", "billing", "deduct", "支付", "扣款", "扣费"],
  ["ui", "frontend", "visual", "mockup", "chart", "界面", "前端", "视觉", "图表"],
  [
    "pitfall",
    "gotcha",
    "caveat",
    "rule",
    "convention",
    "gate",
    "避坑",
    "踩坑",
    "规范",
    "约定",
    "规则",
    "门禁",
    "禁止",
  ],
  ["secret", "token", "credential", "password", "apikey", "密钥", "凭据", "密码"],
];

const ASCII_CONSONANT_DOUBLE_RE = /([bcdfghjklmnpqrstvwxz])\1$/;
const CJK_CHAR_RE = /[\u3041-\u3096\u30a1-\u30fa\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;

/** Conservative rule-based English stemmer for lexical & FTS5 trigram recall. */
function stemEnglishToken(token: string): string {
  if (token.length < 4 || !/^[a-z]+$/.test(token)) return token;
  if (token.endsWith("ification") && token.length >= 11) {
    return `${token.slice(0, -9)}ify`;
  }
  if (token.endsWith("ization") && token.length >= 9) {
    return `${token.slice(0, -7)}ize`;
  }
  if ((token.endsWith("ations") || token.endsWith("itions")) && token.length >= 9) {
    return token.slice(0, -5);
  }
  if ((token.endsWith("ation") || token.endsWith("ition")) && token.length >= 8) {
    return token.slice(0, -4);
  }
  if (token.endsWith("ments") && token.length >= 8) {
    return token.slice(0, -5);
  }
  if (token.endsWith("ment") && token.length >= 7) {
    return token.slice(0, -4);
  }
  if (token.endsWith("ies") && token.length >= 5) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.endsWith("ied") && token.length >= 5) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.endsWith("ing") && token.length >= 6) {
    const base = token.slice(0, -3);
    if (ASCII_CONSONANT_DOUBLE_RE.test(base)) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (token.endsWith("ed") && token.length >= 5) {
    const base = token.slice(0, -2);
    if (ASCII_CONSONANT_DOUBLE_RE.test(base)) {
      return base.slice(0, -1);
    }
    return base;
  }
  if (token.endsWith("es") && token.length >= 5) {
    if (/(?:ch|sh|ss|x|z)es$/.test(token)) {
      return token.slice(0, -2);
    }
    return token.slice(0, -1);
  }
  if (token.endsWith("s") && !token.endsWith("ss") && !token.endsWith("us") && token.length >= 4) {
    return token.slice(0, -1);
  }
  return token;
}

function isAsciiWordChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) // 0-9
  );
}

/** Strict ASCII boundaries for <=3-char tokens ("pr" must not hit "preview"); left boundary for >=4-char stems. */
function matchesAsciiToken(haystackLower: string, token: string): boolean {
  if (token.length === 0) return false;
  const requireRightBoundary = token.length <= 3;
  let fromIndex = 0;
  while (fromIndex <= haystackLower.length - token.length) {
    const found = haystackLower.indexOf(token, fromIndex);
    if (found < 0) return false;
    const leftOk = found === 0 || !isAsciiWordChar(haystackLower.charCodeAt(found - 1));
    const end = found + token.length;
    const rightOk =
      !requireRightBoundary ||
      end >= haystackLower.length ||
      !isAsciiWordChar(haystackLower.charCodeAt(end));
    if (leftOk && rightOk) return true;
    fromIndex = found + 1;
  }
  return false;
}

function matchesTermInText(haystackLower: string, term: string): boolean {
  if (CJK_CHAR_RE.test(term)) {
    return haystackLower.includes(term);
  }
  if (term.includes(" ")) {
    return haystackLower.includes(term);
  }
  return matchesAsciiToken(haystackLower, term);
}

const SECRET_PATTERNS: ReadonlyArray<{ readonly pattern: RegExp; readonly replacement: string }> = [
  { pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  { pattern: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi, replacement: "Bearer [REDACTED]" },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    pattern:
      /\b(password|passwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*["']?([^\s"']{8,})["']?/gi,
    replacement: "$1=[REDACTED]",
  },
];

const CAPTURE_SIGNAL_RE =
  /(记住|以后|每次|默认|不要|别再|禁止|必须|优先|规范|约定|习惯|偏好|原则|踩坑|教训|注意|切记|避免|改成|改用|换成|统一用|remember|always|never|prefer|avoid|convention|rule|default|from now on|instead of|don't|do not|must|pitfall|lesson|gotcha)/i;

const CORRECTION_SIGNAL_RE =
  /(不对|错了|不是这样|不要这样|别这样|不要再|别再|搞错了|说过了|改用|换成|不是用|应该是|不要用|wrong|incorrect|not like that|stop doing|don't do that|instead use|should be|already told you|no,?\s+use)/i;

const STARTER_PLACEHOLDER_RE =
  /^\(Record user communication preferences|^\(Track ongoing multi-thread efforts|^Persistent coordination notes, user preferences, and active fleet context\.$/i;

export interface ExpandedConceptGroup {
  readonly groupIndex: number;
  readonly aliases: ReadonlyArray<string>;
  readonly matchedAsciiTokens: ReadonlyArray<string>;
  readonly matchedCjkBigrams: ReadonlyArray<string>;
  readonly queryTriggers: ReadonlyArray<string>;
}

export interface MemoryQueryTerms {
  readonly normalized: string;
  readonly asciiTokens: ReadonlyArray<string>;
  readonly asciiStems: ReadonlyMap<string, string>;
  readonly trigramTokens: ReadonlyArray<string>;
  readonly ftsTrigramTokens: ReadonlyArray<string>;
  readonly cjkBigrams: ReadonlyArray<string>;
  readonly ftsCjkBigrams: ReadonlyArray<string>;
  readonly cjkSingleChars: ReadonlyArray<string>;
  readonly expandedConcepts: ReadonlyArray<ExpandedConceptGroup>;
  readonly hasShortExpansionToken: boolean;
}

export interface CorpusTermStats {
  readonly docCount: number;
  readonly docFreq: ReadonlyMap<string, number>;
}

export function truncateChars(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars
    .slice(0, Math.max(0, maxChars - 1))
    .join("")
    .trimEnd()}…`;
}

export function normalizeMemorySummary(value: string): string {
  const collapsed = value.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim();
  return truncateChars(redactSensitiveMemoryText(collapsed), BOT_MEMORY_SUMMARY_MAX_CHARS);
}

export function normalizeMemoryDetail(value: string): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) return "";
  return truncateChars(redactSensitiveMemoryText(normalized), BOT_MEMORY_DETAIL_MAX_CHARS);
}

export function redactSensitiveMemoryText(text: string): string {
  let result = text;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function computeMemoryCjkBigrams(summary: string, detail: string): string | null {
  return cjkSearchPairs(`${summary}\n${detail}`);
}

function expandQueryConcepts(
  normalized: string,
  asciiSet: ReadonlySet<string>,
  asciiStems: ReadonlyMap<string, string>,
  cjkBigrams: ReadonlyArray<string>,
): ReadonlyArray<ExpandedConceptGroup> {
  const stemToTokens = new Map<string, Array<string>>();
  for (const [token, stem] of asciiStems.entries()) {
    const list = stemToTokens.get(stem) ?? [];
    list.push(token);
    stemToTokens.set(stem, list);
  }
  const cjkBigramSet = new Set(cjkBigrams);
  const groups: Array<ExpandedConceptGroup> = [];

  for (let i = 0; i < BILINGUAL_CONCEPT_GROUPS.length; i += 1) {
    const group = BILINGUAL_CONCEPT_GROUPS[i]!;
    const matchedAscii = new Set<string>();
    const matchedCjk = new Set<string>();
    const queryTriggers = new Set<string>();

    for (const term of group) {
      if (CJK_CHAR_RE.test(term)) {
        if (normalized.includes(term)) {
          queryTriggers.add(term);
          const pairs = cjkSearchPairs(term);
          if (pairs !== null) {
            for (const pair of pairs.split(" ")) {
              if (cjkBigramSet.has(pair)) matchedCjk.add(pair);
            }
          }
        }
      } else if (term.includes(" ")) {
        if (normalized.includes(term)) {
          queryTriggers.add(term);
          for (const part of term.split(/\s+/)) {
            if (asciiSet.has(part)) matchedAscii.add(part);
          }
        }
      } else {
        const termStem = stemEnglishToken(term);
        if (asciiSet.has(term)) {
          queryTriggers.add(term);
          matchedAscii.add(term);
        }
        const byExactStem = stemToTokens.get(term);
        if (byExactStem !== undefined) {
          queryTriggers.add(term);
          for (const tok of byExactStem) matchedAscii.add(tok);
        }
        if (termStem.length >= 4) {
          const byTermStem = stemToTokens.get(termStem);
          if (byTermStem !== undefined) {
            queryTriggers.add(term);
            for (const tok of byTermStem) matchedAscii.add(tok);
          }
        }
      }
    }

    if (queryTriggers.size > 0) {
      groups.push({
        groupIndex: i,
        aliases: group,
        matchedAsciiTokens: [...matchedAscii],
        matchedCjkBigrams: [...matchedCjk],
        queryTriggers: [...queryTriggers],
      });
    }
  }

  return groups;
}

export function tokenizeMemoryQuery(query: string): MemoryQueryTerms {
  const normalized = query.normalize("NFC").trim().toLowerCase();
  const asciiSet = new Set<string>();
  const asciiStems = new Map<string, string>();
  const trigramSet = new Set<string>();

  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const raw = match[0];
    if (raw.length === 0) continue;
    const subParts = raw.split(/[/:_-]+/).filter((part) => part.length > 0);
    const candidates = subParts.length > 1 ? [raw, ...subParts] : [raw];
    for (const token of candidates) {
      if (token.length === 1) continue;
      if (STOPWORDS.has(token)) continue;
      asciiSet.add(token);
      const stem = stemEnglishToken(token);
      if (stem.length >= 3) {
        asciiStems.set(token, stem);
        trigramSet.add(stem);
      }
      if (token.length >= 3) {
        trigramSet.add(token);
      }
    }
  }

  // Strip unambiguous Chinese question/filler scaffolding before sliding CJK bigrams so
  // natural-language questions do not dilute coverage with cross-clause noise bigrams.
  const cjkCleaned = normalized.replace(CJK_QUERY_NOISE_RE, " ");
  const cjkPairs = cjkSearchPairs(cjkCleaned) ?? cjkSearchPairs(normalized);
  const cjkBigrams =
    cjkPairs === null ? [] : Array.from(new Set(cjkPairs.split(" ").filter((p) => p.length > 0)));
  const cjkSingles = new Set<string>();
  for (const [run] of cjkCleaned.matchAll(CJK_RUN_RE)) {
    if (run.length === 1) {
      cjkSingles.add(run);
    }
  }

  const expandedConcepts = expandQueryConcepts(normalized, asciiSet, asciiStems, cjkBigrams);
  const ftsTrigramSet = new Set<string>(trigramSet);
  const ftsCjkSet = new Set<string>(cjkBigrams);
  let hasShortExpansionToken = false;

  for (const concept of expandedConcepts) {
    for (const alias of concept.aliases) {
      if (CJK_CHAR_RE.test(alias)) {
        const pairs = cjkSearchPairs(alias);
        if (pairs !== null) {
          for (const pair of pairs.split(" ")) {
            if (pair.length > 0) ftsCjkSet.add(pair);
          }
        }
      } else if (!alias.includes(" ")) {
        if (alias.length < 3) {
          hasShortExpansionToken = true;
        } else {
          ftsTrigramSet.add(alias);
          const stem = stemEnglishToken(alias);
          if (stem.length >= 3) ftsTrigramSet.add(stem);
        }
      }
    }
  }

  return {
    normalized,
    asciiTokens: [...asciiSet],
    asciiStems,
    trigramTokens: [...trigramSet],
    ftsTrigramTokens: [...ftsTrigramSet],
    cjkBigrams,
    ftsCjkBigrams: [...ftsCjkSet],
    cjkSingleChars: [...cjkSingles],
    expandedConcepts,
    hasShortExpansionToken,
  };
}

/**
 * Computes lightweight document frequencies across a bounded candidate pool for BM25-style IDF
 * weighting so ubiquitous entities/verbs never drown out rare discriminative terms.
 */
export function buildCorpusTermStats(
  items: ReadonlyArray<Pick<BotMemoryItem, "summary" | "detail">>,
): CorpusTermStats {
  const docFreq = new Map<string, number>();
  for (const item of items) {
    const text = `${item.summary}\n${item.detail}`.normalize("NFC").toLowerCase();
    const seen = new Set<string>();
    for (const match of text.matchAll(ASCII_TOKEN_RE)) {
      const raw = match[0];
      if (raw.length <= 1 || STOPWORDS.has(raw)) continue;
      seen.add(raw);
      const stem = stemEnglishToken(raw);
      if (stem.length >= 3) seen.add(stem);
    }
    const bigrams = cjkSearchPairs(text);
    if (bigrams !== null) {
      for (const pair of bigrams.split(" ")) {
        if (pair.length > 0) seen.add(pair);
      }
    }
    for (const term of seen) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
  }
  return { docCount: items.length, docFreq };
}

function termIdfWeight(term: string, stats?: CorpusTermStats): number {
  if (stats === undefined || stats.docCount < 6) return 1;
  const df = stats.docFreq.get(term) ?? 0;
  // Standard Lucene/BM25 smooth IDF, clamped so single rare hits stay balanced.
  const idf = Math.log(1 + (stats.docCount - df + 0.5) / (df + 0.5));
  return Math.max(0.35, Math.min(3.2, idf));
}

/** Escapes a literal term for SQLite FTS5 MATCH queries (`"term"` with doubled quotes). */
function quoteFts5Term(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

export function buildFts5OrQuery(terms: ReadonlyArray<string>, maxTerms = 12): string | null {
  const unique = Array.from(new Set(terms.map((t) => t.trim()).filter((t) => t.length > 0))).slice(
    0,
    maxTerms,
  );
  if (unique.length === 0) return null;
  return unique.map(quoteFts5Term).join(" OR ");
}

function computeScopeWeight(scopeKind: BotMemoryScopeKind): number {
  switch (scopeKind) {
    case "repo":
      return 1.25;
    case "tag":
      return 1.15;
    case "env":
      return 1.1;
    case "global":
      return 1.0;
  }
}

function computeTrustWeight(trust: BotMemoryTrust): number {
  switch (trust) {
    case "user_explicit":
      return 1.15;
    case "user_correction":
      return 1.12;
    case "lane_outcome":
      return 1.05;
    case "bot_observed":
      return 0.95;
  }
}

function computeRecencyDecay(kind: BotMemoryKind, updatedAtMs: number, nowMs: number): number {
  const ageDays = Math.max(0, (nowMs - updatedAtMs) / MS_PER_DAY);
  switch (kind) {
    case "preference":
    case "lesson":
      return 1.0;
    case "fact":
      return Math.max(0.6, Math.pow(0.5, ageDays / 180));
    case "episode":
      return Math.max(0.15, Math.pow(0.5, ageDays / 21));
  }
}

function computeUtilityScore(
  confidence: number,
  helpfulCount: number,
  contradictedCount: number,
): number {
  const clampedConfidence = Math.min(1, Math.max(0, confidence));
  const feedbackRatio = (helpfulCount + 1) / (helpfulCount + contradictedCount + 2);
  const raw = 0.45 + 0.35 * clampedConfidence + 0.25 * feedbackRatio;
  return Math.min(1.2, Math.max(0.2, raw));
}

function toSimilarityTokenSet(text: string): ReadonlySet<string> {
  const normalized = text.normalize("NFC").toLowerCase();
  const tokens = new Set<string>();
  for (const match of normalized.matchAll(ASCII_TOKEN_RE)) {
    const token = match[0];
    if (token.length >= 2 && !STOPWORDS.has(token)) {
      tokens.add(token);
    }
  }
  const bigrams = cjkSearchPairs(normalized);
  if (bigrams !== null) {
    for (const pair of bigrams.split(" ")) {
      if (pair.length > 0) tokens.add(pair);
    }
  }
  return tokens;
}

export function tokenJaccardSimilarity(left: string, right: string): number {
  const a = toSimilarityTokenSet(left);
  const b = toSimilarityTokenSet(right);
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Computes lexical relevance in `[0, 1]` for a memory item against parsed query terms,
 * combining exact/token/CJK coverage with an optional normalized FTS5 BM25 bonus.
 */
function computeLexicalRelevance(input: {
  readonly summary: string;
  readonly detail: string;
  readonly terms: MemoryQueryTerms;
  readonly ftsRankNormalized?: number | undefined;
  readonly corpusStats?: CorpusTermStats | undefined;
}): number {
  const { summary, detail, terms, ftsRankNormalized, corpusStats } = input;
  const summaryLower = summary.normalize("NFC").toLowerCase();
  const detailLower = detail.normalize("NFC").toLowerCase();
  const fullLower = detailLower.length > 0 ? `${summaryLower}\n${detailLower}` : summaryLower;

  const totalLiteralUnits =
    terms.asciiTokens.length + terms.cjkBigrams.length + terms.cjkSingleChars.length;
  if (totalLiteralUnits === 0 && terms.expandedConcepts.length === 0) {
    return terms.normalized.length > 0 && fullLower.includes(terms.normalized) ? 0.8 : 0;
  }

  // Tokens/bigrams absorbed into a triggered concept group are scored once inside that concept
  // so every query unit shares one unified IDF-weighted denominator (preventing 1-of-N false hits).
  const conceptAscii = new Set<string>();
  const conceptCjk = new Set<string>();
  for (const concept of terms.expandedConcepts) {
    for (const tok of concept.matchedAsciiTokens) conceptAscii.add(tok);
    for (const bg of concept.matchedCjkBigrams) conceptCjk.add(bg);
  }

  let totalWeight = 0;
  let matchedWeight = 0;
  let summaryWeight = 0;
  let signalHits = 0;
  let remainingAsciiCount = 0;

  for (const token of terms.asciiTokens) {
    if (conceptAscii.has(token)) continue;
    remainingAsciiCount += 1;
    const stem = terms.asciiStems.get(token);
    const idf = Math.max(
      termIdfWeight(token, corpusStats),
      stem !== undefined ? termIdfWeight(stem, corpusStats) : 0,
    );
    totalWeight += idf;

    const exactSummary = matchesAsciiToken(summaryLower, token);
    const exactFull = exactSummary || matchesAsciiToken(detailLower, token);
    if (exactSummary) {
      matchedWeight += idf;
      summaryWeight += idf;
      signalHits += 1;
    } else if (exactFull) {
      matchedWeight += idf * 0.88;
      signalHits += 1;
    } else if (stem !== undefined && stem !== token && stem.length >= 4) {
      if (matchesAsciiToken(summaryLower, stem)) {
        matchedWeight += idf * 0.92;
        summaryWeight += idf * 0.92;
        signalHits += 1;
      } else if (matchesAsciiToken(detailLower, stem)) {
        matchedWeight += idf * 0.8;
        signalHits += 1;
      }
    }
  }

  // Sliding CJK bigrams not already covered by concepts; discount cross-word sliding noise.
  let cjkTotalWeight = 0;
  let cjkMatchedWeight = 0;
  let remainingCjkCount = 0;
  for (const bigram of terms.cjkBigrams) {
    if (conceptCjk.has(bigram)) continue;
    remainingCjkCount += 1;
    const idf = termIdfWeight(bigram, corpusStats);
    cjkTotalWeight += idf;
    if (summaryLower.includes(bigram)) {
      cjkMatchedWeight += idf;
      summaryWeight += idf;
      signalHits += 1;
    } else if (detailLower.includes(bigram)) {
      cjkMatchedWeight += idf * 0.85;
      signalHits += 1;
    }
  }
  if (remainingCjkCount > 0) {
    const cjkEffectiveFactor = remainingCjkCount >= 4 ? 0.55 : 1.0;
    totalWeight += cjkTotalWeight * cjkEffectiveFactor;
    matchedWeight += Math.min(cjkTotalWeight * cjkEffectiveFactor, cjkMatchedWeight);
  }

  for (const single of terms.cjkSingleChars) {
    const idf = 0.7;
    totalWeight += idf;
    if (summaryLower.includes(single)) {
      matchedWeight += idf;
      summaryWeight += idf;
      signalHits += 1;
    } else if (detailLower.includes(single)) {
      matchedWeight += idf * 0.7;
      signalHits += 1;
    }
  }

  // Score each triggered concept group once: literal match = 1.0x, expanded synonym = 0.84x.
  for (const concept of terms.expandedConcepts) {
    let conceptIdf = 1.0;
    if (corpusStats !== undefined && corpusStats.docCount >= 6) {
      let maxIdf = 0;
      for (const tok of concept.matchedAsciiTokens) {
        maxIdf = Math.max(maxIdf, termIdfWeight(tok, corpusStats));
      }
      for (const bg of concept.matchedCjkBigrams) {
        maxIdf = Math.max(maxIdf, termIdfWeight(bg, corpusStats));
      }
      if (maxIdf > 0) conceptIdf = maxIdf;
    }
    totalWeight += conceptIdf;

    let literalSummary = false;
    let literalDetail = false;
    for (const trigger of concept.queryTriggers) {
      if (matchesTermInText(summaryLower, trigger)) {
        literalSummary = true;
        break;
      }
      if (!literalDetail && detailLower.length > 0 && matchesTermInText(detailLower, trigger)) {
        literalDetail = true;
      }
    }
    if (!literalSummary && !literalDetail) {
      for (const tok of concept.matchedAsciiTokens) {
        const stem = terms.asciiStems.get(tok);
        if (stem !== undefined && stem.length >= 4) {
          if (matchesAsciiToken(summaryLower, stem)) {
            literalSummary = true;
            break;
          }
          if (!literalDetail && detailLower.length > 0 && matchesAsciiToken(detailLower, stem)) {
            literalDetail = true;
          }
        }
      }
    }

    if (literalSummary) {
      matchedWeight += conceptIdf;
      summaryWeight += conceptIdf;
      signalHits += 1;
      continue;
    }
    if (literalDetail) {
      matchedWeight += conceptIdf * 0.88;
      signalHits += 1;
      continue;
    }

    let aliasSummary = false;
    let aliasDetail = false;
    for (const alias of concept.aliases) {
      if (matchesTermInText(summaryLower, alias)) {
        aliasSummary = true;
        break;
      }
      if (!aliasDetail && detailLower.length > 0 && matchesTermInText(detailLower, alias)) {
        aliasDetail = true;
      }
    }
    if (aliasSummary) {
      matchedWeight += conceptIdf * 0.84;
      summaryWeight += conceptIdf * 0.84;
      signalHits += 1;
    } else if (aliasDetail) {
      matchedWeight += conceptIdf * 0.72;
      signalHits += 1;
    }
  }

  const coverage = totalWeight > 0 ? Math.min(1, matchedWeight / totalWeight) : 0;
  const phraseBonus =
    terms.normalized.length >= 3 && fullLower.includes(terms.normalized) ? 0.2 : 0;
  const summaryBonus =
    totalWeight > 0 && summaryWeight > 0 ? Math.min(0.15, (summaryWeight / totalWeight) * 0.15) : 0;
  const hasRealMatch = signalHits > 0 || phraseBonus > 0;
  const ftsBonus =
    ftsRankNormalized !== undefined && ftsRankNormalized > 0 && hasRealMatch
      ? 0.2 * Math.min(1, ftsRankNormalized)
      : 0;

  if (!hasRealMatch) return 0;

  // Suppress noisy single weak matches on multi-unit queries so generic concepts ("i18n", "test", "release")
  // cannot leak unrelated memories or break abstention.
  const queryUnits =
    remainingAsciiCount + Math.ceil(remainingCjkCount / 2) + terms.expandedConcepts.length;
  const singleWeakHitPenalty =
    queryUnits >= 3 && signalHits <= 1 && phraseBonus === 0 && coverage < 0.35 ? 0.42 : 1.0;

  return Math.min(
    1,
    (coverage * 0.72 + phraseBonus + summaryBonus + ftsBonus) * singleWeakHitPenalty,
  );
}

export interface ScoredMemoryCandidate {
  readonly item: BotMemoryItem;
  readonly score: number;
}

export function scoreMemoryItem(input: {
  readonly item: BotMemoryItem;
  readonly terms: MemoryQueryTerms;
  readonly nowMs: number;
  readonly ftsRankNormalized?: number | undefined;
  readonly corpusStats?: CorpusTermStats | undefined;
}): number {
  const lexical = computeLexicalRelevance({
    summary: input.item.summary,
    detail: input.item.detail,
    terms: input.terms,
    ftsRankNormalized: input.ftsRankNormalized,
    corpusStats: input.corpusStats,
  });
  if (lexical <= 0) return 0;
  const updatedAtMs = Date.parse(input.item.updatedAt);
  const safeUpdatedAtMs = Number.isNaN(updatedAtMs) ? input.nowMs : updatedAtMs;
  const score =
    lexical *
    computeScopeWeight(input.item.scopeKind) *
    computeRecencyDecay(input.item.kind, safeUpdatedAtMs, input.nowMs) *
    computeUtilityScore(
      input.item.confidence,
      input.item.helpfulCount,
      input.item.contradictedCount,
    ) *
    computeTrustWeight(input.item.trust);
  return Math.round(score * 1000) / 1000;
}

export function applyMmr(
  candidates: ReadonlyArray<ScoredMemoryCandidate>,
  limit: number,
  lambda = 0.7,
): ReadonlyArray<ScoredMemoryCandidate> {
  if (candidates.length <= 1 || limit <= 0) return candidates.slice(0, Math.max(0, limit));
  const pool = [...candidates].toSorted((a, b) => b.score - a.score);
  const selected: Array<ScoredMemoryCandidate> = [];

  while (selected.length < limit && pool.length > 0) {
    let bestIndex = 0;
    let bestMmr = -Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      const candidate = pool[i]!;
      let maxSim = 0;
      for (const chosen of selected) {
        const sim = tokenJaccardSimilarity(
          `${candidate.item.summary} ${candidate.item.detail}`,
          `${chosen.item.summary} ${chosen.item.detail}`,
        );
        if (sim > maxSim) maxSim = sim;
      }
      const mmrScore =
        selected.length === 0 ? candidate.score : lambda * candidate.score - (1 - lambda) * maxSim;
      if (mmrScore > bestMmr) {
        bestMmr = mmrScore;
        bestIndex = i;
      }
    }
    selected.push(pool.splice(bestIndex, 1)[0]!);
  }
  return selected;
}

export function toCompactMemoryItem(
  item: BotMemoryItem,
  options?: { readonly score?: number | undefined; readonly includeDetail?: boolean | undefined },
): BotMemoryCompactItem {
  return {
    id: item.id,
    scopeKind: item.scopeKind,
    scopeKey: item.scopeKey,
    kind: item.kind,
    summary: item.summary,
    pinned: item.pinned,
    trust: item.trust,
    confidence: item.confidence,
    ...(options?.score !== undefined ? { score: options.score } : {}),
    ...(options?.includeDetail && item.detail.length > 0 ? { detail: item.detail } : {}),
    sourceThreadId: item.sourceThreadId,
    updatedAt: item.updatedAt,
  };
}

function formatScopeLabel(scopeKind: BotMemoryScopeKind, scopeKey: string): string {
  if (scopeKind === "global") return "global";
  if (scopeKind === "env") return "env";
  const compactKey = scopeKey.length > 42 ? `…${scopeKey.slice(-41)}` : scopeKey;
  return `${scopeKind}:${compactKey}`;
}

export function formatHandoffBlock(input: {
  readonly items: ReadonlyArray<BotMemoryItem>;
  readonly mode: "router_selected" | "auto";
  readonly maxChars?: number | undefined;
  readonly handoffId?: string | undefined;
}): { readonly block: string; readonly includedIds: ReadonlyArray<BotMemoryItem["id"]> } {
  if (input.items.length === 0) {
    return { block: "", includedIds: [] };
  }
  const budget = Math.min(
    input.maxChars ?? BOT_MEMORY_HANDOFF_MAX_CHARS,
    BOT_MEMORY_HANDOFF_MAX_CHARS,
  );
  const idAttr =
    input.handoffId !== undefined && input.handoffId.length > 0 ? ` id="${input.handoffId}"` : "";
  const header = [
    `<bot_memory_handoff mode="${input.mode}" trust="background"${idAttr}>`,
    "<!-- Background notes from Bot memory. Current task instructions and repository files take precedence. -->",
  ].join("\n");
  const footer = "</bot_memory_handoff>";

  const lines: Array<string> = [];
  const includedIds: Array<BotMemoryItem["id"]> = [];
  let used = header.length + footer.length + 2;

  for (const item of input.items) {
    const scope = formatScopeLabel(item.scopeKind, item.scopeKey);
    const line = `- [${scope}][${item.kind}][mem:${item.id}] ${item.summary}`;
    const needed = line.length + 1;
    if (used + needed > budget) {
      if (lines.length === 0) {
        const remaining = budget - used - 2;
        if (remaining > 24) {
          lines.push(truncateChars(line, remaining));
          includedIds.push(item.id);
        }
      }
      break;
    }
    lines.push(line);
    includedIds.push(item.id);
    used += needed;
  }

  if (lines.length === 0) {
    return { block: "", includedIds: [] };
  }

  return {
    block: `${header}\n${lines.join("\n")}\n${footer}`,
    includedIds,
  };
}

export function formatPinnedL0Text(summary: BotMemorySummarySnapshot): string {
  const counts = summary.scopeCounts;
  const header = `Scoped memories: total=${summary.totalActive} (global:${counts.global}, repo:${counts.repo}, tag:${counts.tag}, env:${counts.env}). Use \`t3_bot_memory\` (action="search") to recall relevant items.`;
  if (summary.pinnedItems.length === 0) {
    return header;
  }
  const lines = [header, "", "Pinned core:"];
  let used = lines.join("\n").length;
  for (const item of summary.pinnedItems) {
    const line = `- [${formatScopeLabel(item.scopeKind, item.scopeKey)}][${item.kind}] ${item.summary}`;
    if (used + line.length + 1 > BOT_MEMORY_PINNED_BUDGET_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join("\n");
}

function encodeMarkdownScopeKey(scopeKey: string): string {
  return scopeKey.replace(/%/g, "%25").replace(/\(/g, "%28").replace(/\)/g, "%29");
}

function decodeMarkdownScopeKey(raw: string): string {
  return raw.replace(/%29/gi, ")").replace(/%28/gi, "(").replace(/%25/gi, "%");
}

export function renderMemoriesAsMarkdown(
  items: ReadonlyArray<BotMemoryItem>,
  botName?: string,
  options?: { readonly explicitPrivateIds?: ReadonlySet<string> | undefined },
): string {
  const name = effectiveBotName(botName);
  const active = items.filter((item) => item.status === "active");
  if (active.length === 0) {
    return `# ${name} Memory\n\n(No active memories yet.)\n`;
  }

  const sections: Array<{ readonly title: string; readonly kind: BotMemoryScopeKind }> = [
    { title: "Global", kind: "global" },
    { title: "Tags", kind: "tag" },
    { title: "Repositories", kind: "repo" },
    { title: "Local Environment", kind: "env" },
  ];
  const explicitPrivateIds = options?.explicitPrivateIds;

  const lines: Array<string> = [`# ${name} Memory`, ""];
  for (const section of sections) {
    const matched = active.filter((item) => item.scopeKind === section.kind);
    if (matched.length === 0) continue;
    lines.push(`## ${section.title}`, "");
    for (const item of matched) {
      const pinTag = item.pinned ? "[pinned] " : "";
      const portableScopeAndKind =
        item.scopeKind !== "env" &&
        item.kind !== "episode" &&
        !(item.scopeKind === "repo" && item.scopeKey.startsWith("folder:"));
      const localOnlyTag =
        portableScopeAndKind &&
        item.propagationPolicy !== "trusted-all" &&
        explicitPrivateIds?.has(item.id)
          ? "[local-only] "
          : "";
      const scopeSuffix =
        section.kind === "global" || section.kind === "env"
          ? ""
          : ` (${encodeMarkdownScopeKey(item.scopeKey)})`;
      lines.push(`- ${pinTag}${localOnlyTag}[${item.kind}]${scopeSuffix} ${item.summary}`);
      if (item.detail.trim().length > 0) {
        for (const detailLine of item.detail.replace(/\r\n/g, "\n").split("\n")) {
          lines.push(`  > ${detailLine}`);
        }
      }
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export interface LegacyMemoryEntry {
  readonly summary: string;
  readonly kind: BotMemoryKind;
}

export interface ParsedMemoryMarkdownEntry {
  readonly scopeKind: BotMemoryScopeKind;
  readonly scopeKey: string;
  readonly kind: BotMemoryKind;
  readonly pinned: boolean;
  readonly localOnly: boolean;
  readonly summary: string;
  readonly detail: string;
}

const VALID_MEMORY_KINDS: ReadonlySet<string> = new Set([
  "preference",
  "fact",
  "lesson",
  "episode",
]);

/**
 * Parses `MEMORY.md` (both `renderMemoriesAsMarkdown` exports and hand-edited Markdown)
 * into structured scoped entries so `Edit MEMORY.md` (`replace`) stays lossless with SQLite.
 */
export function parseMemoryMarkdownDocument(
  content: string,
  options?: { readonly strictScopes?: boolean | undefined },
): {
  readonly entries: ReadonlyArray<ParsedMemoryMarkdownEntry>;
  readonly invalidScopeLines: ReadonlyArray<string>;
  readonly unknownHeadings: ReadonlyArray<string>;
} {
  const strictScopes = options?.strictScopes === true;
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const results: Array<{
    scopeKind: BotMemoryScopeKind;
    scopeKey: string;
    kind: BotMemoryKind;
    pinned: boolean;
    localOnly: boolean;
    summary: string;
    detailParts: Array<string>;
  }> = [];
  const invalidScopeLines: Array<string> = [];
  const unknownHeadings: Array<string> = [];

  let sectionScopeKind: BotMemoryScopeKind = "global";
  let sectionDefaultKind: BotMemoryKind | null = null;
  let seenSectionHeading = false;
  let lastEntry: (typeof results)[number] | null = null;

  for (const rawLine of lines) {
    // Explicit exported detail line (`  > ...`) preserves multiline details, including `- ` and `## `.
    if (lastEntry !== null) {
      const explicitDetailMatch = /^\s{2,}>\s?(.*)$/.exec(rawLine);
      if (explicitDetailMatch !== null) {
        lastEntry.detailParts.push(explicitDetailMatch[1]!);
        continue;
      }
    }

    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      lastEntry = null;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch !== null) {
      const hashes = headingMatch[1]!;
      const heading = headingMatch[2]!.trim().toLowerCase();
      lastEntry = null;
      if (heading === "global" || heading === "全局") {
        sectionScopeKind = "global";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      } else if (heading === "tags" || heading === "tag" || heading === "标签") {
        sectionScopeKind = "tag";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      } else if (
        heading === "repositories" ||
        heading === "projects" ||
        heading === "repo" ||
        heading === "项目"
      ) {
        sectionScopeKind = "repo";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      } else if (heading === "local environment" || heading === "local" || heading === "本机") {
        sectionScopeKind = "env";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      } else if (hashes.length === 1 && !seenSectionHeading && results.length === 0) {
        // Top-level document title (`# ...`) does not alter section scope.
      } else if (strictScopes) {
        // Strict replacement rejects any non-canonical heading before legacy substring heuristics
        // so headings like `## Local Environment Preferences` cannot silently widen to global.
        unknownHeadings.push(trimmed);
      } else if (heading.includes("prefer") || heading.includes("偏好")) {
        sectionScopeKind = "global";
        sectionDefaultKind = "preference";
        seenSectionHeading = true;
      } else if (
        heading.includes("lesson") ||
        heading.includes("convention") ||
        heading.includes("规范") ||
        heading.includes("教训")
      ) {
        sectionScopeKind = "global";
        sectionDefaultKind = "lesson";
        seenSectionHeading = true;
      } else if (
        heading.includes("initiative") ||
        heading.includes("active") ||
        heading.includes("进行")
      ) {
        sectionScopeKind = "global";
        sectionDefaultKind = "episode";
        seenSectionHeading = true;
      } else {
        sectionScopeKind = "global";
        sectionDefaultKind = null;
        seenSectionHeading = true;
      }
      continue;
    }

    if (STARTER_PLACEHOLDER_RE.test(trimmed) || /^\(no active memories yet\.?\)$/i.test(trimmed)) {
      lastEntry = null;
      continue;
    }

    // Legacy plain indented continuation line belongs to the preceding bullet's `detail`.
    if (
      lastEntry !== null &&
      /^\s{2,}\S/.test(rawLine) &&
      !/^\s*(?:[-*+]|\d+\.)\s+/.test(rawLine)
    ) {
      lastEntry.detailParts.push(trimmed);
      continue;
    }

    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(trimmed);
    let body = (bulletMatch !== null ? bulletMatch[1]! : trimmed).trim();
    if (body.length === 0 || STARTER_PLACEHOLDER_RE.test(body)) {
      lastEntry = null;
      continue;
    }

    let pinned = false;
    let localOnly = false;
    while (true) {
      const pinnedMatch = /^\[pinned\]\s+/i.exec(body);
      if (pinnedMatch !== null) {
        pinned = true;
        body = body.slice(pinnedMatch[0].length).trim();
        continue;
      }
      const localMatch = /^\[local-only\]\s+/i.exec(body);
      if (localMatch !== null) {
        localOnly = true;
        body = body.slice(localMatch[0].length).trim();
        continue;
      }
      break;
    }

    let kind: BotMemoryKind = sectionDefaultKind ?? "fact";
    const kindMatch = /^\[([a-z]+)\]\s+/i.exec(body);
    if (kindMatch !== null && VALID_MEMORY_KINDS.has(kindMatch[1]!.toLowerCase())) {
      kind = kindMatch[1]!.toLowerCase() as BotMemoryKind;
      body = body.slice(kindMatch[0].length).trim();
    }

    let scopeKind: BotMemoryScopeKind = sectionScopeKind;
    let scopeKey = scopeKind === "env" ? "local" : "global";
    if (scopeKind === "repo" || scopeKind === "tag") {
      const scopeMatch = /^\(([^)]+)\)\s+(.+)$/.exec(body);
      if (scopeMatch !== null && scopeMatch[1]!.trim().length > 0) {
        scopeKey = decodeMarkdownScopeKey(scopeMatch[1]!.trim());
        body = scopeMatch[2]!.trim();
      } else if (strictScopes) {
        invalidScopeLines.push(trimmed);
        lastEntry = null;
        continue;
      } else {
        scopeKind = "global";
        scopeKey = "global";
      }
    }

    const summary = normalizeMemorySummary(body);
    if (summary.length === 0) {
      lastEntry = null;
      continue;
    }
    const entry = {
      scopeKind,
      scopeKey,
      kind,
      pinned,
      localOnly,
      summary,
      detailParts: [] as Array<string>,
    };
    results.push(entry);
    lastEntry = entry;
  }

  return {
    entries: results.map((entry) => ({
      scopeKind: entry.scopeKind,
      scopeKey: entry.scopeKey,
      kind: entry.kind,
      pinned: entry.pinned,
      localOnly: entry.localOnly,
      summary: entry.summary,
      detail: normalizeMemoryDetail(entry.detailParts.join("\n")),
    })),
    invalidScopeLines,
    unknownHeadings,
  };
}

export function parseLegacyMemoryMarkdown(content: string): ReadonlyArray<LegacyMemoryEntry> {
  return parseMemoryMarkdownDocument(content).entries.map((entry) => ({
    summary: entry.summary,
    kind: entry.kind,
  }));
}

export function detectCaptureSignal(userText: string, assistantText: string): boolean {
  const combined = `${userText}\n${assistantText}`;
  if (combined.trim().length < 18) return false;
  return CAPTURE_SIGNAL_RE.test(combined);
}

export function detectCorrectionSignal(userText: string): boolean {
  if (userText.trim().length < 4) return false;
  return CORRECTION_SIGNAL_RE.test(userText);
}
