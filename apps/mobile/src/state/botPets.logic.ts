import type { MergedBotPetCatalog } from "@t3tools/client-runtime/state/botPets";
import {
  CustomBotPetId,
  isValidCustomBotPetId,
  type BotPetCatalogSnapshot,
  type EnvironmentId,
} from "@t3tools/contracts";

export interface CustomBotPetSyncCount {
  readonly syncedCount: number;
  readonly totalCapableCount: number;
}

/**
 * Computes per-pet sync progress across all connected pet-capable environments using already
 * subscribed catalog snapshots (zero extra RPC calls).
 */
export function deriveCustomBotPetSyncCounts(input: {
  readonly mergedCatalog: MergedBotPetCatalog;
  readonly capableEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly snapshotsByEnv: ReadonlyMap<EnvironmentId, BotPetCatalogSnapshot | undefined>;
}): ReadonlyMap<CustomBotPetId, CustomBotPetSyncCount> {
  const totalCapableCount = input.capableEnvironmentIds.length;
  const counts = new Map<CustomBotPetId, CustomBotPetSyncCount>();
  if (input.mergedCatalog.activePacks.length === 0) return counts;

  for (const winner of input.mergedCatalog.activePacks) {
    let syncedCount = 0;
    for (const environmentId of input.capableEnvironmentIds) {
      const snapshot = input.snapshotsByEnv.get(environmentId);
      if (snapshot === undefined) continue;
      const matched = snapshot.packs.some(
        (pack) =>
          pack.id === winner.id &&
          pack.deletedAt === null &&
          pack.digest === winner.digest &&
          pack.name === winner.name,
      );
      if (matched) syncedCount += 1;
    }
    counts.set(winner.id, { syncedCount, totalCapableCount });
  }
  return counts;
}

/** Derives a valid lowercase CustomBotPetId from any Unicode pet name. */
export function slugifyMobileBotPetId(input: string): CustomBotPetId {
  const ascii = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (ascii.length > 0 && isValidCustomBotPetId(ascii)) {
    return CustomBotPetId.make(ascii);
  }
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = (hash >>> 0).toString(36).slice(0, 6) || "1";
  const candidate = ascii.length > 0 ? `${ascii}-pet` : `pet-${suffix}`;
  return CustomBotPetId.make(isValidCustomBotPetId(candidate) ? candidate : `pet-${suffix}`);
}
