import { useAtomValue } from "@effect/atom-react";
import {
  createEnabledEnvironmentIdsAtom,
  enabledEnvironmentIds,
} from "@t3tools/client-runtime/state/connections";
import { createTagAtoms, type MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { connectedEnvironmentIdsAtom } from "./presentation";
import { serverEnvironment } from "./server";

/** All enabled environments whose cached/retained tags stay visible while offline or connecting. */
const enabledTagEnvironmentIdsAtom = createEnabledEnvironmentIdsAtom(
  environmentCatalog.catalogValueAtom,
  "mobile-enabled-tag-environment-ids",
);

/** Only subscribe/write tags against servers advertising `capabilities.repositoryTags`. */
const tagCapableEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> =>
  get(connectedEnvironmentIdsAtom).filter(
    (environmentId) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .repositoryTags === true,
  ),
).pipe(Atom.withLabel("mobile-tag-capable-environment-ids"));

/**
 * Mobile has no local server, so `primaryEnvironmentIdAtom` is omitted: writes target the first
 * connected tag-capable environment and fan out asynchronously to every remaining one.
 */
export const tagEnvironment = createTagAtoms(connectionAtomRuntime, {
  connectedEnvironmentIdsAtom: tagCapableEnvironmentIdsAtom,
  cachedEnvironmentIdsAtom: enabledTagEnvironmentIdsAtom,
  generateUuid: uuidv4,
});

/**
 * True once every enabled environment has read its cached tags so tag-grouped home lists do not
 * paint as untagged repositories before the launch splash hides.
 */
export const tagCachesReadAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalog.isReady) return false;
  let allRead = true;
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    if (!get(tagEnvironment.cacheReadAtom(environmentId))) allRead = false;
  }
  return allRead;
}).pipe(Atom.withLabel("mobile-tag-caches-read"));

export const mergedTagRegistryAtom = tagEnvironment.mergedRegistryAtom as ReturnType<
  typeof tagEnvironment.makeMergedRegistryAtom
>;

export function useMergedTagRegistry(): MergedTagRegistry {
  return useAtomValue(mergedTagRegistryAtom);
}
