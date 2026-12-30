import { describe, expect, it } from "vite-plus/test";
import {
  claudeLedgerDelta,
  claudeModelLedger,
  normalizeClaudeTurnTokenUsage,
} from "./ClaudeTurnTokenUsage.ts";
import {
  accumulateCodexTurnTokenUsage,
  closeCodexTurnGenerationStep,
  completeCodexTurnTokenUsage,
  getCodexTurnAccumulator,
  makeCodexTurnTokenUsageState,
  readCodexTurnLiveGenerationMetrics,
  recordCodexTurnOutputItemCompleted,
  recordCodexTurnOutputItemStarted,
  resetCodexTurnGenerationStep,
} from "./CodexTurnTokenUsage.ts";

const breakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  outputTokens: output,
  reasoningOutputTokens: 0,
});
const update = (total: ReturnType<typeof breakdown>, last = total) => ({
  total,
  last,
  modelContextWindow: 200_000,
});

describe("billable native turn usage", () => {
  it("adds each Codex response once and excludes the prior resumed history", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    const first = update(breakdown(1010, 505, 102), breakdown(10, 5, 2));
    expect(accumulateCodexTurnTokenUsage(state, "turn", first)).toBe(2);
    expect(accumulateCodexTurnTokenUsage(state, "turn", first)).toBe(2);
    expect(
      accumulateCodexTurnTokenUsage(
        state,
        "turn",
        update(breakdown(1030, 515, 108), breakdown(20, 10, 6)),
      ),
    ).toBe(8);
    expect(completeCodexTurnTokenUsage(state, "turn", true)).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 30,
      cachedInputTokens: 15,
      outputTokens: 8,
      reasoningTokens: 0,
    });
  });

  it("does not count a response twice after a late Codex snapshot from the previous turn", () => {
    const state = makeCodexTurnTokenUsageState();
    const previous = update(breakdown(100, 40, 20));
    state.activeTurnId = "current";
    // A restored report can still provide the first baseline, before this turn reports usage.
    accumulateCodexTurnTokenUsage(state, "previous", previous);
    accumulateCodexTurnTokenUsage(
      state,
      "current",
      update(breakdown(140, 60, 25), breakdown(30, 15, 4)),
    );
    accumulateCodexTurnTokenUsage(state, "previous", previous);
    accumulateCodexTurnTokenUsage(
      state,
      "current",
      update(breakdown(170, 75, 29), breakdown(30, 15, 4)),
    );
    expect(completeCodexTurnTokenUsage(state, "current", true)).toMatchObject({
      usageStatus: "complete",
      inputTokens: 70,
      cachedInputTokens: 35,
      outputTokens: 9,
    });
  });

  it("keeps previous responses when compaction resets Codex cumulative counters", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 40, 20)));
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(20, 5, 3)));
    getCodexTurnAccumulator(state, "turn").hasSubagents = true;
    expect(completeCodexTurnTokenUsage(state, "turn", false)).toMatchObject({
      usageStatus: "partial",
      hasSubagents: true,
      inputTokens: 120,
      cachedInputTokens: 45,
      outputTokens: 23,
    });
  });

  it("does not bill late Codex updates against the next active turn", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "next";
    expect(
      accumulateCodexTurnTokenUsage(state, "previous", update(breakdown(100, 10, 20))),
    ).toBeUndefined();
    accumulateCodexTurnTokenUsage(
      state,
      "next",
      update(breakdown(104, 12, 21), breakdown(4, 2, 1)),
    );
    expect(completeCodexTurnTokenUsage(state, "next", true)).toMatchObject({
      inputTokens: 4,
      outputTokens: 1,
    });
    expect(completeCodexTurnTokenUsage(state, "missing", false).usageStatus).toBe("unavailable");
  });

  it("counts Claude cached input inside total input and bounds thinking output", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        {
          subtype: "success",
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 10,
            output_tokens: 20,
            output_tokens_details: { thinking_tokens: 25 },
          },
        },
        true,
        "completed",
      ),
    ).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: true,
      inputTokens: 150,
      cachedInputTokens: 40,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 20,
    });
  });

  it.each(["failed", "interrupted", "completed"] as const)(
    "retains measured Claude steering usage as partial after %s without final usage",
    (status) => {
      expect(
        normalizeClaudeTurnTokenUsage(
          status === "completed" ? { subtype: "success" } : undefined,
          true,
          status,
          [
            { input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 20 },
            { input_tokens: 5, cache_read_input_tokens: 2, output_tokens: 3 },
          ],
        ),
      ).toEqual({
        usageStatus: "partial",
        usageScope: "main_agent",
        hasSubagents: true,
        inputTokens: 147,
        cachedInputTokens: 42,
        outputTokens: 23,
      });
    },
  );

  it.each([undefined])(
    "keeps unavailable Claude usage unavailable without measured segments (%s)",
    (usage) => {
      expect(
        normalizeClaudeTurnTokenUsage({ subtype: "success", usage }, false, "completed")
          .usageStatus,
      ).toBe("unavailable");
    },
  );

  it("measures Claude ledger growth only from a known, nondecreasing baseline", () => {
    const ledger = (output: number) =>
      claudeModelLedger({ "claude-sonnet-4-6": { inputTokens: 100, outputTokens: output } });
    expect(claudeLedgerDelta(ledger(10), ledger(25))).toEqual({ inputTokens: 0, outputTokens: 15 });
    expect(claudeLedgerDelta(ledger(25), ledger(10))).toBeUndefined();
    expect(claudeLedgerDelta(undefined, ledger(10))).toBeUndefined();
    expect(claudeModelLedger({})).toBeUndefined();
  });

  it("adds Claude steering segments to the final measured result once", () => {
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 5, output_tokens: 3 } },
        false,
        "completed",
        [{ input_tokens: 4, output_tokens: 2 }],
      ),
    ).toMatchObject({ usageStatus: "complete", inputTokens: 9, outputTokens: 5 });
  });

  it("tracks Codex per-step generation duration excluding tool execution, retries, and unmeasured steps", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn";

    // Step 1: reasoning + tool call argument generation, then a 10s tool execution gap.
    recordCodexTurnOutputItemStarted(state, "turn", 2_000);
    recordCodexTurnOutputItemCompleted(state, "turn", 3_200);
    closeCodexTurnGenerationStep(state, "turn", 3_500);
    // A second tool starting later does not extend generation time.
    closeCodexTurnGenerationStep(state, "turn", 13_500);
    accumulateCodexTurnTokenUsage(state, "turn", update(breakdown(100, 0, 150)));
    expect(readCodexTurnLiveGenerationMetrics(state, "turn")).toEqual({
      turnGenerationDurationMs: 1_500,
      turnGenerationOutputTokens: 150,
    });

    // Step 2: retried partial output is discarded before the succeeding attempt.
    recordCodexTurnOutputItemStarted(state, "turn", 15_000);
    resetCodexTurnGenerationStep(state, "turn");

    // Step 2 (unmeasured tool-only step with no reasoning/message output): skipped from generation totals.
    closeCodexTurnGenerationStep(state, "turn", 18_000);
    accumulateCodexTurnTokenUsage(
      state,
      "turn",
      update(breakdown(120, 0, 180), breakdown(20, 0, 30)),
    );

    // Step 3: final answer streams over 500ms.
    recordCodexTurnOutputItemStarted(state, "turn", 20_000);
    recordCodexTurnOutputItemCompleted(state, "turn", 20_500);
    accumulateCodexTurnTokenUsage(
      state,
      "turn",
      update(breakdown(150, 0, 230), breakdown(30, 0, 50)),
    );

    expect(completeCodexTurnTokenUsage(state, "turn", true)).toEqual({
      usageStatus: "complete",
      usageScope: "main_agent",
      hasSubagents: false,
      inputTokens: 150,
      cachedInputTokens: 0,
      outputTokens: 230,
      reasoningTokens: 0,
      generationDurationMs: 2_000,
      generationOutputTokens: 200,
    });
  });

  it("pairs Claude generation duration with complete totals when all messages were measured and excludes local commands", () => {
    // Third-party gateways may omit per-message delta output_tokens while result.usage has totals.
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 100, output_tokens: 400 } },
        false,
        "completed",
        [],
        {
          generation: {
            pairedDurationMs: 0,
            pairedOutputTokens: 0,
            totalMeasuredDurationMs: 2_000,
            allMessagesMeasured: true,
          },
        },
      ),
    ).toMatchObject({
      usageStatus: "complete",
      outputTokens: 400,
      generationDurationMs: 2_000,
      generationOutputTokens: 400,
    });

    // Mixed measured + unmeasured steps only pair the measured steps' tokens and duration.
    expect(
      normalizeClaudeTurnTokenUsage(
        { subtype: "success", usage: { input_tokens: 100, output_tokens: 400 } },
        false,
        "completed",
        [],
        {
          generation: {
            pairedDurationMs: 1_500,
            pairedOutputTokens: 250,
            totalMeasuredDurationMs: 1_500,
            allMessagesMeasured: false,
          },
        },
      ),
    ).toMatchObject({
      usageStatus: "complete",
      outputTokens: 400,
      generationDurationMs: 1_500,
      generationOutputTokens: 250,
    });

    // Local commands never record generation speed.
    const localCommandUsage = normalizeClaudeTurnTokenUsage(
      {
        subtype: "success",
        local_command: "/compact",
        usage: { input_tokens: 10, output_tokens: 20 },
      },
      false,
      "completed",
      [],
      {
        generation: {
          pairedDurationMs: 1_000,
          pairedOutputTokens: 20,
          totalMeasuredDurationMs: 1_000,
          allMessagesMeasured: true,
        },
      },
    );
    expect(localCommandUsage.generationDurationMs).toBeUndefined();
    expect(localCommandUsage.generationOutputTokens).toBeUndefined();
  });
});
