import { DEFAULT_ZEN_COOKIE_AUTO_SYNC, type ZenCookieAutoSyncMapping } from "@t3tools/contracts";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useEffect } from "react";
import { useMessages } from "gt-react";

import { previewBridge } from "~/components/preview/previewBridge";
import { usePrimarySettings } from "~/hooks/useSettings";
import { useEnvironmentIds, usePrimaryEnvironment } from "~/state/environments";
import { usePrimaryManagedPolicy } from "~/state/managedPolicy";

export const mappingSignature = (mapping: ZenCookieAutoSyncMapping) =>
  `${mapping.sourceId}\u0000${mapping.sourceProfileDirectory}\u0000${mapping.sourceContainerId}\u0000${mapping.targetProfileId}`;

type ConfigureCompletedListener = (completed: Promise<void>) => void;
const configureCompletedListeners = new Set<ConfigureCompletedListener>();
let pendingConfigure: Promise<void> = Promise.resolve();

export function awaitZenCookieAutoSyncConfigured(): Promise<void> {
  return pendingConfigure;
}

export function subscribeZenCookieAutoSyncConfigured(
  listener: ConfigureCompletedListener,
): () => void {
  configureCompletedListeners.add(listener);
  return () => {
    configureCompletedListeners.delete(listener);
  };
}

/**
 * Keeps the desktop main process in step with this device's opt-in Zen cookie sync setting.
 * Mounted at the app root so a restart or reconnect starts the watchers without opening Settings.
 */
export function ZenCookieAutoSyncBridge() {
  const messages = useMessages();
  const settings = usePrimarySettings((current) => current.zenCookieAutoSync);
  const environmentId = usePrimaryEnvironment()?.environmentId ?? null;
  const catalogEnvironmentIds = useEnvironmentIds();
  const policy = usePrimaryManagedPolicy();
  const denial = managedCapabilityDenial(policy, "browserCookieImport", messages);

  const current = settings ?? DEFAULT_ZEN_COOKIE_AUTO_SYNC;
  const enabledForSync = denial === undefined && current.enabled;
  // `current` is a new object on every server settings update; primitive keys keep unrelated
  // updates or catalog reorderings from restarting the main process watchers.
  const mappingsKey = current.mappings.map(mappingSignature).join("|");
  const environmentIdsKey =
    environmentId === null
      ? ""
      : JSON.stringify([...new Set([environmentId, ...catalogEnvironmentIds])].toSorted());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the desktop main process, which owns the cookie watchers, in step with this saved setting.
  useEffect(() => {
    if (previewBridge === null || environmentId === null) return;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `mappingsKey` represents `current.mappings`, so an unrelated settings update does not restart the watchers.
    const mappings = denial === undefined ? current.mappings : [];
    const parsedEnvironmentIds =
      environmentIdsKey === "" ? [] : (JSON.parse(environmentIdsKey) as ReadonlyArray<string>);
    const environmentIds = [
      environmentId,
      ...parsedEnvironmentIds.filter((candidate) => candidate !== environmentId),
    ];
    // Normalize through Promise.resolve so non-thenable bridge stubs still yield a real Promise.
    const request = Promise.resolve(
      previewBridge.configureZenCookieAutoSync({
        environmentId,
        environmentIds,
        enabled: enabledForSync,
        mappings: [...mappings],
      }),
    )
      .then(() => undefined)
      .catch(() => undefined);
    pendingConfigure = request;
    void request.then(() => {
      if (pendingConfigure !== request) return;
      for (const listener of configureCompletedListeners) listener(request);
    });
  }, [environmentId, environmentIdsKey, enabledForSync, mappingsKey, denial]);

  return null;
}
