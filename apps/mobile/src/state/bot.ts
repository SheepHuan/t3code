import { useAtomValue } from "@effect/atom-react";
import {
  aggregateMultiEnvBotInbox,
  resolveBotPendingDecisionCount,
  type MultiEnvBotInboxAggregation,
} from "@t3tools/client-runtime/bot-inbox";
import {
  DEFAULT_BOT_NAME,
  effectiveBotName,
  resolveEnvironmentMachineKind,
  type BotPetStyle,
  type BotRouterOverviewSnapshot,
  type BotWatchdogSnapshot,
  type EnvironmentId,
  type ServerConfig,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";

import {
  localizedBotName,
  resolveEffectiveBotPetStyle,
  type ActiveBotTarget,
  type BotEnvironmentSnapshot,
} from "../features/bot/bot.logic";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { workspaceConnections } from "./workspace";

export type { ActiveBotTarget, BotEnvironmentSnapshot };
export { resolveEffectiveBotPetStyle };
export const botPreferencesSaveCommand = saveMobilePreferences;

const TRANSIENT_RECONNECT_STATES = new Set(["connecting", "reconnecting"]);

/**
 * The environment the Bot page and its header entry last targeted. Shared so opening the Bot from
 * a thread lands on that thread's environment instead of whichever one happens to come first.
 */
export const preferredBotEnvironmentIdAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:preferred-bot-environment-id"),
);

export function setPreferredBotEnvironmentId(environmentId: EnvironmentId | null): void {
  appAtomRegistry.set(preferredBotEnvironmentIdAtom, environmentId);
}

/**
 * The live Home filter target for the Bot tab; `undefined` means fall back to the persisted
 * `mobilePreferencesAtom` filter. Once set, it stays authoritative so a stale preference write
 * cannot pin the tab to the previous environment.
 */
export const workspaceBotEnvironmentIdAtom = Atom.make<EnvironmentId | null | undefined>(
  undefined,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:workspace-bot-environment-id"));

/** Mirrors a Home environment-filter change into the Bot tab and clears an explicit override. */
export function syncWorkspaceBotEnvironmentId(environmentId: EnvironmentId | null): void {
  Atom.batch(() => {
    appAtomRegistry.set(workspaceBotEnvironmentIdAtom, environmentId);
    appAtomRegistry.set(preferredBotEnvironmentIdAtom, null);
  });
}

/**
 * Picks the Bot tab's target: explicit override, Home filter, then any connected environment, each
 * tolerating transient reconnects for live hosts. Configured offline environments still yield a
 * target as a last resort so a dropped connection keeps the Bot tab instead of removing it.
 */
export function resolveActiveBotTarget(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connectionState: string;
  }>;
  readonly serverConfigs: ReadonlyMap<
    EnvironmentId,
    Pick<ServerConfig, "environment" | "settings">
  >;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly workspaceEnvironmentId: EnvironmentId | null;
}): ActiveBotTarget | null {
  const { environments, serverConfigs, preferredEnvironmentId, workspaceEnvironmentId } = input;
  const connectionStateById = new Map<EnvironmentId, string>();
  for (const environment of environments) {
    connectionStateById.set(environment.environmentId, environment.connectionState);
  }
  const targetFor = (
    environmentId: EnvironmentId | null,
    states: "connected" | "live" | "any",
  ): ActiveBotTarget | null => {
    if (environmentId === null) return null;
    const connectionState = connectionStateById.get(environmentId);
    if (connectionState === undefined) return null;
    if (states === "connected" && connectionState !== "connected") return null;
    if (
      states === "live" &&
      connectionState !== "connected" &&
      !TRANSIENT_RECONNECT_STATES.has(connectionState)
    ) {
      return null;
    }
    const config = serverConfigs.get(environmentId);
    if (config === undefined || config.settings.botEnabled !== true) return null;
    const machineKind =
      "platform" in config.environment && config.environment.platform !== undefined
        ? resolveEnvironmentMachineKind(config)
        : (config.settings.environmentIcon ?? "server");
    return {
      environmentId,
      label: config.environment.label,
      machineKind,
      settings: config.settings,
    };
  };
  return (
    targetFor(preferredEnvironmentId, "live") ??
    targetFor(workspaceEnvironmentId, "live") ??
    environments
      .map((environment) => targetFor(environment.environmentId, "connected"))
      .find((target): target is ActiveBotTarget => target !== null) ??
    environments
      .map((environment) => targetFor(environment.environmentId, "live"))
      .find((target): target is ActiveBotTarget => target !== null) ??
    targetFor(preferredEnvironmentId, "any") ??
    targetFor(workspaceEnvironmentId, "any") ??
    environments
      .map((environment) => targetFor(environment.environmentId, "any"))
      .find((target): target is ActiveBotTarget => target !== null) ??
    null
  );
}

/** Every connected environment with Bot enabled, in listing order. */
export const activeBotTargetsAtom = Atom.make((get): ReadonlyArray<ActiveBotTarget> => {
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  const targets: ActiveBotTarget[] = [];
  for (const environment of environments) {
    if (environment.connectionState !== "connected") continue;
    const config = configs.get(environment.environmentId);
    if (config?.settings.botEnabled === true) {
      const machineKind =
        "platform" in config.environment && config.environment.platform !== undefined
          ? resolveEnvironmentMachineKind(config)
          : (config.settings.environmentIcon ?? "server");
      targets.push({
        environmentId: environment.environmentId,
        label: config.environment.label,
        machineKind,
        settings: config.settings,
      });
    }
  }
  return targets;
}).pipe(Atom.withLabel("mobile:active-bot-targets"));

/** Every enabled environment with Bot enabled (regardless of live connection phase), in listing order. */
export const configuredBotTargetsAtom = Atom.make((get): ReadonlyArray<ActiveBotTarget> => {
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  const targets: ActiveBotTarget[] = [];
  for (const environment of environments) {
    if (!environment.isEnabled) continue;
    const config = configs.get(environment.environmentId);
    if (config?.settings.botEnabled === true) {
      targets.push({
        environmentId: environment.environmentId,
        label: config.environment.label,
        settings: config.settings,
      });
    }
  }
  return targets;
}).pipe(Atom.withLabel("mobile:configured-bot-targets"));

/**
 * The Bot tab's workspace target: the live Home filter once set, otherwise the persisted one,
 * and `undefined` while preferences are still loading so the Bot screen can release its fallback.
 */
export const effectiveWorkspaceBotEnvironmentIdAtom = Atom.make(
  (get): EnvironmentId | null | undefined => {
    const liveWorkspaceEnvironmentId = get(workspaceBotEnvironmentIdAtom);
    if (liveWorkspaceEnvironmentId !== undefined) return liveWorkspaceEnvironmentId;
    const preferences = get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadListFilters?.environmentId ?? null)
      : undefined;
  },
).pipe(Atom.withLabel("mobile:effective-workspace-bot-environment-id"));

/** The single environment the Bot tab renders, falling back as described in the resolver. */
export const activeBotTargetAtom = Atom.make((get): ActiveBotTarget | null => {
  const environments = get(workspaceConnections.environmentsAtom);
  const serverConfigs = get(environmentServerConfigsAtom);
  const preferredEnvironmentId = get(preferredBotEnvironmentIdAtom);
  const workspaceEnvironmentId = get(effectiveWorkspaceBotEnvironmentIdAtom) ?? null;
  return resolveActiveBotTarget({
    environments,
    serverConfigs,
    preferredEnvironmentId,
    workspaceEnvironmentId,
  });
}).pipe(Atom.withLabel("mobile:active-bot-target"));

export const activeBotEnabledAtom = Atom.make((get): boolean => {
  return get(activeBotTargetAtom) !== null;
}).pipe(Atom.withLabel("mobile:active-bot-enabled"));

export const activeBotNameAtom = Atom.make((get): string => {
  const target = get(activeBotTargetAtom);
  return target !== null ? effectiveBotName(target.settings.botName) : DEFAULT_BOT_NAME;
}).pipe(Atom.withLabel("mobile:active-bot-name"));

const EMPTY_BOT_PET_STYLE_OVERRIDES_BY_ENV: Readonly<Record<string, BotPetStyle>> = {};

export const botPetStyleOverrideAtom = Atom.make((get): BotPetStyle | null => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.botPetStyleOverride ?? null)
    : null;
}).pipe(Atom.withLabel("mobile:bot-pet-style-override"));

export const botPetStyleOverridesByEnvAtom = Atom.make(
  (get): Readonly<Record<string, BotPetStyle>> => {
    const preferences = get(mobilePreferencesAtom);
    return AsyncResult.isSuccess(preferences)
      ? (preferences.value.botPetStyleOverridesByEnv ?? EMPTY_BOT_PET_STYLE_OVERRIDES_BY_ENV)
      : EMPTY_BOT_PET_STYLE_OVERRIDES_BY_ENV;
  },
).pipe(Atom.withLabel("mobile:bot-pet-style-overrides-by-env"));

export const activeBotPetStyleAtom = Atom.make((get): BotPetStyle => {
  const override = get(botPetStyleOverrideAtom);
  const overridesByEnv = get(botPetStyleOverridesByEnvAtom);
  const target = get(activeBotTargetAtom);
  return resolveEffectiveBotPetStyle(
    override,
    target?.settings.botPetStyle,
    overridesByEnv,
    target?.environmentId,
  );
}).pipe(Atom.withLabel("mobile:active-bot-pet-style"));

/** Live Bot overview snapshots across every connected Bot-enabled environment. */
export const allConnectedBotOverviewsAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, BotRouterOverviewSnapshot | null> => {
    const targets = get(activeBotTargetsAtom);
    const entries = new Map<EnvironmentId, BotRouterOverviewSnapshot | null>();
    for (const target of targets) {
      const result = get(
        serverEnvironment.botRouterOverview({ environmentId: target.environmentId, input: {} }),
      );
      entries.set(target.environmentId, AsyncResult.isSuccess(result) ? result.value : null);
    }
    return entries;
  },
).pipe(Atom.withLabel("mobile:all-connected-bot-overviews"));

/** Live Bot watchdog snapshots across every connected Bot-enabled environment. */
export const allConnectedBotWatchdogsAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, BotWatchdogSnapshot | null> => {
    const targets = get(activeBotTargetsAtom);
    const entries = new Map<EnvironmentId, BotWatchdogSnapshot | null>();
    for (const target of targets) {
      const result = get(
        serverEnvironment.botWatchdogSnapshot({ environmentId: target.environmentId, input: {} }),
      );
      entries.set(target.environmentId, AsyncResult.isSuccess(result) ? result.value : null);
    }
    return entries;
  },
).pipe(Atom.withLabel("mobile:all-connected-bot-watchdogs"));

/** Live work items across connected Bot-enabled environments that support work items. */
export const allConnectedBotWorkItemsAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, ReadonlyArray<WorkItemSummary>> => {
    const targets = get(activeBotTargetsAtom);
    const configs = get(environmentServerConfigsAtom);
    const entries = new Map<EnvironmentId, ReadonlyArray<WorkItemSummary>>();
    for (const target of targets) {
      if (configs.get(target.environmentId)?.workItems !== true) continue;
      const result = get(
        serverEnvironment.workItemsLive({
          environmentId: target.environmentId,
          input: { limit: 100 },
        }),
      );
      entries.set(target.environmentId, AsyncResult.isSuccess(result) ? result.value.items : []);
    }
    return entries;
  },
).pipe(Atom.withLabel("mobile:all-connected-bot-work-items"));

const EMPTY_ACTIVE_BOT_TARGETS_ATOM = Atom.make<ReadonlyArray<ActiveBotTarget>>([]).pipe(
  Atom.withLabel("mobile:active-bot-targets:empty"),
);

const EMPTY_CONNECTED_BOT_OVERVIEWS_ATOM = Atom.make<
  ReadonlyMap<EnvironmentId, BotRouterOverviewSnapshot | null>
>(new Map()).pipe(Atom.withLabel("mobile:all-connected-bot-overviews:empty"));

const EMPTY_CONNECTED_BOT_WATCHDOGS_ATOM = Atom.make<
  ReadonlyMap<EnvironmentId, BotWatchdogSnapshot | null>
>(new Map()).pipe(Atom.withLabel("mobile:all-connected-bot-watchdogs:empty"));

const EMPTY_CONNECTED_BOT_WORK_ITEMS_ATOM = Atom.make<
  ReadonlyMap<EnvironmentId, ReadonlyArray<WorkItemSummary>>
>(new Map()).pipe(Atom.withLabel("mobile:all-connected-bot-work-items:empty"));

/** Multi-machine Bot inbox aggregation across every connected Bot-enabled environment. */
export const allConnectedBotInboxAtom = Atom.make((get): MultiEnvBotInboxAggregation => {
  const targets = get(activeBotTargetsAtom);
  const overviews = get(allConnectedBotOverviewsAtom);
  return aggregateMultiEnvBotInbox(
    targets.map((target) => ({
      environmentId: target.environmentId,
      environmentLabel: target.label,
      overview: overviews.get(target.environmentId) ?? null,
    })),
  );
}).pipe(Atom.withLabel("mobile:all-connected-bot-inbox"));

/** Unified pending decision count aggregated across every connected Bot-enabled environment. */
export const allConnectedBotPendingCountAtom = Atom.make((get): number => {
  return get(allConnectedBotInboxAtom).totalPendingCount;
}).pipe(Atom.withLabel("mobile:all-connected-bot-pending-count"));

export function useActiveBotTargets(enabled = true): ReadonlyArray<ActiveBotTarget> {
  return useAtomValue(enabled ? activeBotTargetsAtom : EMPTY_ACTIVE_BOT_TARGETS_ATOM);
}

export function useConfiguredBotTargets(enabled = true): ReadonlyArray<ActiveBotTarget> {
  return useAtomValue(enabled ? configuredBotTargetsAtom : EMPTY_ACTIVE_BOT_TARGETS_ATOM);
}

export function useActiveBotTarget(): ActiveBotTarget | null {
  return useAtomValue(activeBotTargetAtom);
}

export function useActiveBotEnabled(): boolean {
  return useAtomValue(activeBotEnabledAtom);
}

export function useActiveBotName(): string {
  const m = useMessages();
  return localizedBotName(useAtomValue(activeBotNameAtom), m);
}

export function useBotPetStyleOverride(): BotPetStyle | null {
  return useAtomValue(botPetStyleOverrideAtom);
}

export function useBotPetStyleOverridesByEnv(): Readonly<Record<string, BotPetStyle>> {
  return useAtomValue(botPetStyleOverridesByEnvAtom);
}

export function useActiveBotPetStyle(): BotPetStyle {
  return useAtomValue(activeBotPetStyleAtom);
}

export function useEffectiveBotPetStyle(
  envPetStyle?: BotPetStyle | null,
  environmentId?: EnvironmentId | null,
): BotPetStyle {
  const override = useBotPetStyleOverride();
  const overridesByEnv = useBotPetStyleOverridesByEnv();
  return resolveEffectiveBotPetStyle(override, envPetStyle, overridesByEnv, environmentId);
}

export function useEnvironmentBotPetStyle(environmentId: EnvironmentId | null): BotPetStyle {
  const override = useBotPetStyleOverride();
  const overridesByEnv = useBotPetStyleOverridesByEnv();
  const configs = useAtomValue(environmentServerConfigsAtom);
  const envPetStyle =
    environmentId === null ? undefined : configs.get(environmentId)?.settings.botPetStyle;
  return resolveEffectiveBotPetStyle(override, envPetStyle, overridesByEnv, environmentId);
}

export function useAllConnectedBotOverviews(
  enabled = true,
): ReadonlyMap<EnvironmentId, BotRouterOverviewSnapshot | null> {
  return useAtomValue(enabled ? allConnectedBotOverviewsAtom : EMPTY_CONNECTED_BOT_OVERVIEWS_ATOM);
}

export function useAllConnectedBotWatchdogs(
  enabled = true,
): ReadonlyMap<EnvironmentId, BotWatchdogSnapshot | null> {
  return useAtomValue(enabled ? allConnectedBotWatchdogsAtom : EMPTY_CONNECTED_BOT_WATCHDOGS_ATOM);
}

export function useAllConnectedBotWorkItems(
  enabled = true,
): ReadonlyMap<EnvironmentId, ReadonlyArray<WorkItemSummary>> {
  return useAtomValue(enabled ? allConnectedBotWorkItemsAtom : EMPTY_CONNECTED_BOT_WORK_ITEMS_ATOM);
}

export function useAllConnectedBotInbox(): MultiEnvBotInboxAggregation {
  return useAtomValue(allConnectedBotInboxAtom);
}

export function useAllConnectedBotPendingCount(): number {
  return useAtomValue(allConnectedBotPendingCountAtom);
}

export function usePreferredBotEnvironmentId(): EnvironmentId | null {
  return useAtomValue(preferredBotEnvironmentIdAtom);
}

export function useWorkspaceBotEnvironmentId(): EnvironmentId | null | undefined {
  return useAtomValue(effectiveWorkspaceBotEnvironmentIdAtom);
}

const ZERO_BOT_PENDING_COUNT_ATOM = Atom.make(0).pipe(
  Atom.withLabel("mobile:bot-pending-count:zero"),
);

const botPendingCountForEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): number => {
    const environments = get(workspaceConnections.environmentsAtom);
    const connected = environments.some(
      (environment) =>
        environment.environmentId === environmentId && environment.connectionState === "connected",
    );
    if (!connected) return 0;
    const result = get(serverEnvironment.botRouterOverview({ environmentId, input: {} }));
    return activeBotPendingDecisionCount(AsyncResult.isSuccess(result) ? result.value : null);
  }).pipe(Atom.withLabel(`mobile:bot-pending-count:${environmentId}`)),
);

export function activeBotPendingDecisionCount(
  overview: BotRouterOverviewSnapshot | null | undefined,
): number {
  return resolveBotPendingDecisionCount(overview);
}

/**
 * Without an environmentId, returns the unified pending count aggregated across all connected
 * Bot environments (used by iOS/Android tab badges). With an explicit environmentId, returns that
 * environment's pending count.
 */
export function useActiveBotPendingCount(environmentId?: EnvironmentId | null): number {
  return useAtomValue(
    environmentId === undefined
      ? allConnectedBotPendingCountAtom
      : environmentId === null
        ? ZERO_BOT_PENDING_COUNT_ATOM
        : botPendingCountForEnvironmentAtom(environmentId),
  );
}

export function useBotEnvironmentSnapshot(
  environmentId: EnvironmentId | null,
): BotEnvironmentSnapshot | null {
  const environments = useAtomValue(workspaceConnections.environmentsAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  if (environmentId === null) return null;
  const environment = environments.find((candidate) => candidate.environmentId === environmentId);
  return {
    present: environment !== undefined,
    connectionState: environment?.connectionState ?? null,
    config: serverConfigs.get(environmentId),
  };
}
