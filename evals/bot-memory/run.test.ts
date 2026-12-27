import { describe, expect, it } from "vite-plus/test";

import { EVAL_CASES, OOD_EVAL_CASES } from "./cases.ts";
import { gradeCase, summarizeArm } from "./grader.ts";
import { runBotMemoryBenchmark, runBotMemoryHybridComparison } from "./run.ts";

describe("bot-memory eval grader and retrieval benchmark", () => {
  it("grades positive, abstention, and leakage cases accurately", () => {
    const positive = gradeCase({
      testCase: {
        id: "t1",
        category: "single_hop_recall",
        description: "pos",
        query: "q",
        expectedKeys: ["k1"],
        forbiddenKeys: ["k2"],
      },
      returnedKeys: ["k0", "k1"],
      injectedChars: 120,
    });
    expect(positive.passed).toBe(true);
    expect(positive.mrr).toBe(0.5);
    expect(positive.leakedForbidden).toBe(false);

    const leaked = gradeCase({
      testCase: {
        id: "t2",
        category: "scope_isolation",
        description: "leak",
        query: "q",
        expectedKeys: ["k1"],
        forbiddenKeys: ["k2"],
      },
      returnedKeys: ["k1", "k2"],
      injectedChars: 120,
    });
    expect(leaked.passed).toBe(false);
    expect(leaked.leakedForbidden).toBe(true);

    const summary = summarizeArm("test", [positive, leaked]);
    expect(summary.scopeLeakageRate).toBe(0.5);
  });

  it("outperforms legacy 4KB MEMORY.md truncation with 0% scope leakage and high core recall", async () => {
    const coreCases = EVAL_CASES.filter((c) => c.category !== "semantic_paraphrase_stress");
    const core = await runBotMemoryBenchmark(coreCases);
    expect(core.structured.summary.scopeLeakageRate).toBe(0);
    expect(core.structured.summary.knowledgeUpdateAccuracy).toBe(1);
    expect(core.structured.summary.abstentionAccuracy).toBe(1);
    expect(core.structured.summary.recallAt5).toBeGreaterThanOrEqual(0.9);
    expect(core.structured.summary.recallAt5).toBeGreaterThan(core.legacy.summary.recallAt5);
    expect(core.structured.summary.avgInjectedChars).toBeLessThan(
      core.legacy.summary.avgInjectedChars / 4,
    );

    const full = await runBotMemoryBenchmark(EVAL_CASES);
    expect(full.structured.summary.recallAt5).toBe(1);
    expect(full.structured.summary.scopeLeakageRate).toBe(0);
    expect(full.structured.summary.abstentionAccuracy).toBe(1);
    expect(full.structured.summary.recallAt5).toBeGreaterThan(full.legacy.summary.recallAt5);
  });

  it("recalls zero-overlap OOD pairs via Route B hybrid while preserving scope isolation and auto-handoff abstention", async () => {
    const hybrid = await runBotMemoryHybridComparison();
    expect(OOD_EVAL_CASES.length).toBe(8);
    expect(hybrid.sparseStandard.summary.recallAt5).toBe(1);
    expect(hybrid.sparseOod.summary.recallAt5).toBe(0);
    expect(hybrid.sparseAbstention.summary.abstentionAccuracy).toBe(1);
    expect(hybrid.hybridOod.summary.recallAt5).toBe(1);
    expect(hybrid.hybridScope.summary.scopeLeakageRate).toBe(0);
    expect(hybrid.hybridAbstention.summary.abstentionAccuracy).toBe(1);
  });
});
