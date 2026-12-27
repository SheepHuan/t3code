import type { ScopedThreadRef } from "@t3tools/contracts";

import type * as Persistence from "../platform/persistence.ts";
import { threadKey } from "./entities.ts";

export interface ThreadDeleteObserver {
  readonly onDelete: (deletedAt: number) => void;
}

export interface ThreadResumeDeleteTarget {
  deletedAt?: number | undefined;
  snapshot: unknown;
}

interface PendingDeletionEntry {
  deletedAt: number;
  count: number;
}

interface ResumeCleanupRecord {
  readonly byKey: Map<string, Set<WeakRef<ThreadResumeDeleteTarget>>>;
  readonly key: string;
  readonly ref: WeakRef<ThreadResumeDeleteTarget>;
}

const activeObserversByCache = new WeakMap<
  Persistence.EnvironmentCacheStore["Service"],
  Map<string, Set<ThreadDeleteObserver>>
>();

const resumeTargetsByCache = new WeakMap<
  Persistence.EnvironmentCacheStore["Service"],
  Map<string, Set<WeakRef<ThreadResumeDeleteTarget>>>
>();

const pendingDeletionsByCache = new WeakMap<
  Persistence.EnvironmentCacheStore["Service"],
  Map<string, PendingDeletionEntry>
>();

const resumeTargetRegistry = new FinalizationRegistry<ResumeCleanupRecord>(
  ({ byKey, key, ref }) => {
    const targets = byKey.get(key);
    if (targets === undefined) return;
    targets.delete(ref);
    if (targets.size === 0) byKey.delete(key);
  },
);

export function registerActiveThreadDeleteObserver(
  cache: Persistence.EnvironmentCacheStore["Service"],
  ref: ScopedThreadRef,
  observer: ThreadDeleteObserver,
): () => void {
  const key = threadKey(ref);
  let byKey = activeObserversByCache.get(cache);
  if (byKey === undefined) {
    byKey = new Map();
    activeObserversByCache.set(cache, byKey);
  }
  let observers = byKey.get(key);
  if (observers === undefined) {
    observers = new Set();
    byKey.set(key, observers);
  }
  observers.add(observer);
  return () => {
    observers.delete(observer);
    if (observers.size === 0) byKey.delete(key);
  };
}

export function registerResumeThreadDeleteTarget(
  cache: Persistence.EnvironmentCacheStore["Service"],
  ref: ScopedThreadRef,
  target: ThreadResumeDeleteTarget,
): () => void {
  const key = threadKey(ref);
  let byKey = resumeTargetsByCache.get(cache);
  if (byKey === undefined) {
    byKey = new Map();
    resumeTargetsByCache.set(cache, byKey);
  }
  let targets = byKey.get(key);
  if (targets === undefined) {
    targets = new Set();
    byKey.set(key, targets);
  }
  for (const existing of targets) {
    const deref = existing.deref();
    if (deref === undefined) {
      targets.delete(existing);
    } else if (deref === target) {
      return () => {
        resumeTargetRegistry.unregister(existing);
        targets.delete(existing);
        if (targets.size === 0) byKey.delete(key);
      };
    }
  }
  const weakRef = new WeakRef(target);
  targets.add(weakRef);
  resumeTargetRegistry.register(target, { byKey, key, ref: weakRef }, weakRef);
  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    resumeTargetRegistry.unregister(weakRef);
    targets.delete(weakRef);
    if (targets.size === 0) byKey.delete(key);
  };
}

export function pendingDeletedThreadSequence(
  cache: Persistence.EnvironmentCacheStore["Service"],
  ref: ScopedThreadRef,
): number {
  return pendingDeletionsByCache.get(cache)?.get(threadKey(ref))?.deletedAt ?? 0;
}

/**
 * Synchronously marks a deleted thread across active readers and warm resume caches before async
 * storage removal runs, so a reader closing before its own delete event arrives never re-saves it.
 */
export function beginDeletedThreadCache(
  cache: Persistence.EnvironmentCacheStore["Service"],
  ref: ScopedThreadRef,
  deletedAt: number,
): () => void {
  const key = threadKey(ref);
  let pendingByKey = pendingDeletionsByCache.get(cache);
  if (pendingByKey === undefined) {
    pendingByKey = new Map();
    pendingDeletionsByCache.set(cache, pendingByKey);
  }
  const existingPending = pendingByKey.get(key);
  const pendingEntry: PendingDeletionEntry =
    existingPending === undefined
      ? { deletedAt, count: 1 }
      : {
          deletedAt: Math.max(existingPending.deletedAt, deletedAt),
          count: existingPending.count + 1,
        };
  pendingByKey.set(key, pendingEntry);

  const observers = activeObserversByCache.get(cache)?.get(key);
  if (observers !== undefined) {
    for (const observer of observers) observer.onDelete(deletedAt);
  }

  const targetsByKey = resumeTargetsByCache.get(cache);
  const targets = targetsByKey?.get(key);
  if (targets !== undefined) {
    for (const refTarget of targets) {
      const target = refTarget.deref();
      if (target === undefined) {
        resumeTargetRegistry.unregister(refTarget);
        targets.delete(refTarget);
        continue;
      }
      target.deletedAt = Math.max(target.deletedAt ?? 0, deletedAt);
      target.snapshot = undefined;
    }
    if (targets.size === 0) targetsByKey?.delete(key);
  }

  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const current = pendingByKey.get(key);
    if (current === undefined) return;
    current.count -= 1;
    if (current.count <= 0) pendingByKey.delete(key);
  };
}
