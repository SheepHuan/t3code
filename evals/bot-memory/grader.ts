import type { EvalCategory, EvalQueryCase } from "./cases.ts";

export interface CaseEvaluationRow {
  readonly id: string;
  readonly category: EvalCategory;
  readonly returnedKeys: ReadonlyArray<string>;
  readonly expectedKeys: ReadonlyArray<string>;
  readonly forbiddenKeys: ReadonlyArray<string>;
  readonly expectEmpty: boolean;
  readonly injectedChars: number;
  readonly recallAt3: number;
  readonly recallAt5: number;
  readonly precisionAt5: number;
  readonly mrr: number;
  readonly leakedForbidden: boolean;
  readonly abstentionPassed: boolean | null;
  readonly passed: boolean;
}

export interface ArmSummary {
  readonly armName: string;
  readonly totalCases: number;
  readonly passedCases: number;
  readonly recallAt3: number;
  readonly recallAt5: number;
  readonly precisionAt5: number;
  readonly mrr: number;
  readonly scopeLeakageRate: number;
  readonly knowledgeUpdateAccuracy: number;
  readonly abstentionAccuracy: number;
  readonly avgInjectedChars: number;
  readonly byCategory: Readonly<
    Record<EvalCategory, { readonly passed: number; readonly total: number }>
  >;
}

export function gradeCase(input: {
  readonly testCase: EvalQueryCase;
  readonly returnedKeys: ReadonlyArray<string>;
  readonly injectedChars: number;
}): CaseEvaluationRow {
  const { testCase, returnedKeys, injectedChars } = input;
  const expected = testCase.expectedKeys;
  const forbidden = testCase.forbiddenKeys ?? [];
  const expectEmpty = testCase.expectEmpty === true;

  const top3 = returnedKeys.slice(0, 3);
  const top5 = returnedKeys.slice(0, 5);
  const expectedSet = new Set(expected);
  const forbiddenSet = new Set(forbidden);

  const leakedForbidden = returnedKeys.some((key) => forbiddenSet.has(key));

  if (expectEmpty) {
    const abstentionPassed = returnedKeys.length === 0 && !leakedForbidden;
    return {
      id: testCase.id,
      category: testCase.category,
      returnedKeys,
      expectedKeys: expected,
      forbiddenKeys: forbidden,
      expectEmpty: true,
      injectedChars,
      recallAt3: abstentionPassed ? 1 : 0,
      recallAt5: abstentionPassed ? 1 : 0,
      precisionAt5: abstentionPassed ? 1 : 0,
      mrr: abstentionPassed ? 1 : 0,
      leakedForbidden,
      abstentionPassed,
      passed: abstentionPassed,
    };
  }

  const hits3 = expected.filter((key) => top3.includes(key)).length;
  const hits5 = expected.filter((key) => top5.includes(key)).length;
  const recallAt3 = expected.length === 0 ? 1 : hits3 / expected.length;
  const recallAt5 = expected.length === 0 ? 1 : hits5 / expected.length;
  const relevantInTop5 = top5.filter((key) => expectedSet.has(key)).length;
  const precisionAt5 = top5.length === 0 ? 0 : relevantInTop5 / top5.length;

  let mrr = 0;
  for (let i = 0; i < returnedKeys.length; i += 1) {
    if (expectedSet.has(returnedKeys[i]!)) {
      mrr = 1 / (i + 1);
      break;
    }
  }

  const passed = recallAt5 === 1 && !leakedForbidden;

  return {
    id: testCase.id,
    category: testCase.category,
    returnedKeys,
    expectedKeys: expected,
    forbiddenKeys: forbidden,
    expectEmpty: false,
    injectedChars,
    recallAt3,
    recallAt5,
    precisionAt5,
    mrr,
    leakedForbidden,
    abstentionPassed: null,
    passed,
  };
}

function mean(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function summarizeArm(armName: string, rows: ReadonlyArray<CaseEvaluationRow>): ArmSummary {
  const positiveRows = rows.filter((r) => !r.expectEmpty);
  const abstentionRows = rows.filter((r) => r.expectEmpty);
  const leakageEligible = rows.filter((r) => r.forbiddenKeys.length > 0);
  const updateRows = rows.filter((r) => r.category === "knowledge_update");

  const categories: ReadonlyArray<EvalCategory> = [
    "single_hop_recall",
    "cjk_and_code_tokens",
    "scope_isolation",
    "knowledge_update",
    "abstention_negative",
    "lesson_and_handoff",
    "semantic_paraphrase_stress",
  ];
  const byCategory = Object.fromEntries(
    categories.map((cat) => {
      const subset = rows.filter((r) => r.category === cat);
      return [cat, { passed: subset.filter((r) => r.passed).length, total: subset.length }];
    }),
  ) as Record<EvalCategory, { readonly passed: number; readonly total: number }>;

  return {
    armName,
    totalCases: rows.length,
    passedCases: rows.filter((r) => r.passed).length,
    recallAt3: mean(positiveRows.map((r) => r.recallAt3)),
    recallAt5: mean(positiveRows.map((r) => r.recallAt5)),
    precisionAt5: mean(positiveRows.map((r) => r.precisionAt5)),
    mrr: mean(positiveRows.map((r) => r.mrr)),
    scopeLeakageRate:
      leakageEligible.length === 0
        ? 0
        : leakageEligible.filter((r) => r.leakedForbidden).length / leakageEligible.length,
    knowledgeUpdateAccuracy:
      updateRows.length === 0 ? 1 : updateRows.filter((r) => r.passed).length / updateRows.length,
    abstentionAccuracy:
      abstentionRows.length === 0
        ? 1
        : abstentionRows.filter((r) => r.abstentionPassed === true).length / abstentionRows.length,
    avgInjectedChars: Math.round(mean(rows.map((r) => r.injectedChars))),
    byCategory,
  };
}

export function formatComparisonMarkdown(
  legacy: ArmSummary,
  structured: ArmSummary,
  structuredRows: ReadonlyArray<CaseEvaluationRow>,
): string {
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const lines = [
    "# Bot Memory Retrieval & Governance Evaluation",
    "",
    "| Metric | Legacy `MEMORY.md` (4KB Truncation) | New Structured FTS5+CJK | Delta |",
    "| :--- | :---: | :---: | :---: |",
    `| Overall Pass Rate | ${legacy.passedCases}/${legacy.totalCases} (${pct(legacy.passedCases / legacy.totalCases)}) | **${structured.passedCases}/${structured.totalCases} (${pct(structured.passedCases / structured.totalCases)})** | +${structured.passedCases - legacy.passedCases} |`,
    `| Recall@3 (Positive) | ${pct(legacy.recallAt3)} | **${pct(structured.recallAt3)}** | ${pct(structured.recallAt3 - legacy.recallAt3)} |`,
    `| Recall@5 (Positive) | ${pct(legacy.recallAt5)} | **${pct(structured.recallAt5)}** | ${pct(structured.recallAt5 - legacy.recallAt5)} |`,
    `| MRR (Positive) | ${legacy.mrr.toFixed(3)} | **${structured.mrr.toFixed(3)}** | ${(structured.mrr - legacy.mrr).toFixed(3)} |`,
    `| Precision@5 | ${pct(legacy.precisionAt5)} | **${pct(structured.precisionAt5)}** | ${pct(structured.precisionAt5 - legacy.precisionAt5)} |`,
    `| Scope Leakage Rate (↓) | ${pct(legacy.scopeLeakageRate)} | **${pct(structured.scopeLeakageRate)}** | ${pct(structured.scopeLeakageRate - legacy.scopeLeakageRate)} |`,
    `| Knowledge Update Accuracy | ${pct(legacy.knowledgeUpdateAccuracy)} | **${pct(structured.knowledgeUpdateAccuracy)}** | ${pct(structured.knowledgeUpdateAccuracy - legacy.knowledgeUpdateAccuracy)} |`,
    `| Abstention Accuracy | ${pct(legacy.abstentionAccuracy)} | **${pct(structured.abstentionAccuracy)}** | ${pct(structured.abstentionAccuracy - legacy.abstentionAccuracy)} |`,
    `| Avg Injected Context (chars ↓) | ${legacy.avgInjectedChars} | **${structured.avgInjectedChars}** | ${structured.avgInjectedChars - legacy.avgInjectedChars} |`,
    "",
    "## Category Breakdown (New Structured FTS5+CJK)",
    "",
    "| Category | Passed | Legacy Passed |",
    "| :--- | :---: | :---: |",
    ...(Object.keys(structured.byCategory) as Array<EvalCategory>).map(
      (cat) =>
        `| \`${cat}\` | ${structured.byCategory[cat].passed}/${structured.byCategory[cat].total} | ${legacy.byCategory[cat].passed}/${legacy.byCategory[cat].total} |`,
    ),
  ];

  const failed = structuredRows.filter((r) => !r.passed);
  if (failed.length > 0) {
    lines.push("", "## Failed Cases (Diagnostics)", "");
    for (const row of failed) {
      lines.push(
        `- \`${row.id}\` (${row.category}): expected=${JSON.stringify(row.expectedKeys)}, got=${JSON.stringify(row.returnedKeys)}, leaked=${row.leakedForbidden}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
