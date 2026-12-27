import {
  BOT_MEMORY_AUTO_HANDOFF_MIN_COSINE,
  BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE,
  BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE_SAMPLES,
  type BotMemoryItem,
  type BotMemorySearchGateMode,
} from "@t3tools/contracts";

import { applyMmr, type ScoredMemoryCandidate } from "./botMemoryScoring.ts";

const RRF_K = 40;
const RRF_SPARSE_WEIGHT = 1.15;
const RRF_VECTOR_WEIGHT = 1.0;
const RRF_MAX = (RRF_SPARSE_WEIGHT + RRF_VECTOR_WEIGHT) / (RRF_K + 1);
const ROUTER_MIN_COSINE = 0.28;
const ROUTER_MIN_ZSCORE = 1.25;
const ROUTER_MIN_MARGIN = 0.04;
const ROUTER_MARGIN_MIN_COSINE = 0.35;

export interface QuantizedEmbeddingInt8 {
  readonly bytes: Uint8Array;
  readonly dim: number;
  readonly scale: number;
}

export interface StoredMemoryEmbedding {
  readonly model: string;
  readonly dim: number;
  readonly bytes: Uint8Array;
  readonly scale: number;
}

export interface HybridFusionCandidate {
  readonly item: BotMemoryItem;
  readonly sparseScore: number;
  readonly embedding: StoredMemoryEmbedding | null;
}

export interface HybridFusedResult {
  readonly item: BotMemoryItem;
  readonly score: number;
  readonly sparseScore: number;
  readonly cosineScore: number | null;
  readonly zScore: number | null;
}

function l2Normalize(vector: Float32Array | ReadonlyArray<number>): Float32Array {
  const length = vector.length;
  const out = new Float32Array(length);
  if (length === 0) return out;
  let sumSq = 0;
  for (let i = 0; i < length; i += 1) {
    const value = vector[i] ?? 0;
    if (Number.isFinite(value)) {
      sumSq += value * value;
    }
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) return out;
  for (let i = 0; i < length; i += 1) {
    const value = vector[i] ?? 0;
    out[i] = Number.isFinite(value) ? value / norm : 0;
  }
  return out;
}

export function quantizeEmbeddingInt8(
  vector: Float32Array | ReadonlyArray<number>,
): QuantizedEmbeddingInt8 {
  const normalized = l2Normalize(vector);
  let maxAbs = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const abs = Math.abs(normalized[i] ?? 0);
    if (abs > maxAbs) maxAbs = abs;
  }
  const scale = maxAbs <= 1e-8 ? 1 : maxAbs / 127;
  const q = new Int8Array(normalized.length);
  for (let i = 0; i < normalized.length; i += 1) {
    const rounded = Math.round((normalized[i] ?? 0) / scale);
    q[i] = Math.max(-127, Math.min(127, rounded));
  }
  return {
    bytes: new Uint8Array(q.buffer, q.byteOffset, q.byteLength),
    dim: q.length,
    scale,
  };
}

export function cosineInt8(query: QuantizedEmbeddingInt8, target: QuantizedEmbeddingInt8): number {
  if (
    query.dim !== target.dim ||
    query.dim === 0 ||
    query.bytes.byteLength !== query.dim ||
    target.bytes.byteLength !== target.dim
  ) {
    return 0;
  }
  const qView = new Int8Array(query.bytes.buffer, query.bytes.byteOffset, query.bytes.byteLength);
  const tView = new Int8Array(
    target.bytes.buffer,
    target.bytes.byteOffset,
    target.bytes.byteLength,
  );
  let dot = 0;
  for (let i = 0; i < query.dim; i += 1) {
    dot += qView[i]! * tView[i]!;
  }
  const raw = dot * query.scale * target.scale;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-1, Math.min(1, raw));
}

function pureSparseFallback(
  candidates: ReadonlyArray<HybridFusionCandidate>,
  minSparseScore: number,
  limit: number,
): ReadonlyArray<HybridFusedResult> {
  const byItem = new Map<BotMemoryItem, HybridFusedResult>();
  const kept: Array<ScoredMemoryCandidate> = [];
  for (const candidate of candidates) {
    if (candidate.sparseScore < minSparseScore) continue;
    kept.push({ item: candidate.item, score: candidate.sparseScore });
    byItem.set(candidate.item, {
      item: candidate.item,
      score: candidate.sparseScore,
      sparseScore: candidate.sparseScore,
      cosineScore: null,
      zScore: null,
    });
  }
  return applyMmr(kept, limit).flatMap((selected) => {
    const result = byItem.get(selected.item);
    return result === undefined ? [] : [result];
  });
}

export function fuseHybridMemories(input: {
  readonly candidates: ReadonlyArray<HybridFusionCandidate>;
  readonly queryEmbedding: QuantizedEmbeddingInt8 | null;
  readonly activeModelId: string | null;
  readonly gateMode: BotMemorySearchGateMode;
  readonly minSparseScore: number;
  readonly limit: number;
}): ReadonlyArray<HybridFusedResult> {
  if (input.candidates.length === 0 || input.limit <= 0) return [];
  const { queryEmbedding, activeModelId } = input;
  if (queryEmbedding === null || activeModelId === null) {
    return pureSparseFallback(input.candidates, input.minSparseScore, input.limit);
  }

  const cosineByIndex = new Map<number, number>();
  const vectorScored: Array<{ readonly index: number; readonly cosine: number }> = [];
  for (let i = 0; i < input.candidates.length; i += 1) {
    const embedding = input.candidates[i]!.embedding;
    if (
      embedding === null ||
      embedding.model !== activeModelId ||
      embedding.dim !== queryEmbedding.dim
    ) {
      continue;
    }
    const cosine = cosineInt8(queryEmbedding, embedding);
    cosineByIndex.set(i, cosine);
    vectorScored.push({ index: i, cosine });
  }

  const vectorSamples = vectorScored.length;
  if (vectorSamples === 0) {
    return pureSparseFallback(input.candidates, input.minSparseScore, input.limit);
  }

  let cosineSum = 0;
  for (const entry of vectorScored) cosineSum += entry.cosine;
  const mean = cosineSum / vectorSamples;
  let varianceSum = 0;
  for (const entry of vectorScored) {
    const diff = entry.cosine - mean;
    varianceSum += diff * diff;
  }
  const std = Math.sqrt(varianceSum / vectorSamples);

  const sparseRanked = input.candidates
    .map((candidate, index) => ({ index, sparseScore: candidate.sparseScore }))
    .filter((entry) => entry.sparseScore > 0)
    .toSorted((a, b) => b.sparseScore - a.sparseScore);
  const rankAByIndex = new Map<number, number>();
  for (let rank = 0; rank < sparseRanked.length; rank += 1) {
    rankAByIndex.set(sparseRanked[rank]!.index, rank);
  }

  const vectorRanked = [...vectorScored].toSorted((a, b) => b.cosine - a.cosine);
  const rankBByIndex = new Map<number, number>();
  for (let rank = 0; rank < vectorRanked.length; rank += 1) {
    rankBByIndex.set(vectorRanked[rank]!.index, rank);
  }

  const routerVectorCutoff = Math.max(input.limit * 2, 10);
  const topCosine = vectorRanked[0]?.cosine ?? 0;
  const byItem = new Map<BotMemoryItem, HybridFusedResult>();
  const kept: Array<ScoredMemoryCandidate> = [];

  for (let i = 0; i < input.candidates.length; i += 1) {
    const candidate = input.candidates[i]!;
    const cosine = cosineByIndex.get(i) ?? null;
    const zScore = cosine === null ? null : std > 1e-6 ? (cosine - mean) / std : 0;
    const rankA = rankAByIndex.get(i) ?? -1;
    const rankB = rankBByIndex.get(i) ?? -1;

    const passesSparse = candidate.sparseScore >= input.minSparseScore;
    const passesRouterVector =
      rankB >= 0 &&
      rankB < routerVectorCutoff &&
      cosine !== null &&
      cosine >= ROUTER_MIN_COSINE &&
      (vectorSamples >= BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE_SAMPLES
        ? std > 1e-4 &&
          ((zScore !== null && zScore >= ROUTER_MIN_ZSCORE) ||
            (cosine - mean >= ROUTER_MIN_MARGIN && cosine >= ROUTER_MARGIN_MIN_COSINE))
        : vectorSamples === 1 || (cosine >= topCosine - 0.15 && (cosine > mean || cosine >= 0.65)));
    const passesVector =
      input.gateMode === "auto"
        ? vectorSamples >= BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE_SAMPLES &&
          zScore !== null &&
          cosine !== null &&
          zScore >= BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE &&
          cosine >= BOT_MEMORY_AUTO_HANDOFF_MIN_COSINE
        : passesRouterVector;
    if (!passesSparse && !passesVector) continue;

    const rrf =
      (rankA >= 0 ? RRF_SPARSE_WEIGHT / (RRF_K + rankA + 1) : 0) +
      (rankB >= 0 ? RRF_VECTOR_WEIGHT / (RRF_K + rankB + 1) : 0);
    // Preserve lexical priority on exact hits while letting strong vector-only hits rank cleanly.
    const hybridScore =
      Math.round(Math.min(1, Math.max(candidate.sparseScore, (rrf / RRF_MAX) * 0.92)) * 1000) /
      1000;

    kept.push({ item: candidate.item, score: hybridScore });
    byItem.set(candidate.item, {
      item: candidate.item,
      score: hybridScore,
      sparseScore: candidate.sparseScore,
      cosineScore: cosine,
      zScore,
    });
  }

  return applyMmr(kept, input.limit).flatMap((selected) => {
    const result = byItem.get(selected.item);
    return result === undefined ? [] : [result];
  });
}
