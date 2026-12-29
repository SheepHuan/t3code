import { useAtomValue } from "@effect/atom-react";
import {
  aggregateMultiEnvBotInbox,
  reconcileBotRouterOverviewWithShells,
  type MultiEnvBotInboxAggregation,
} from "@t3tools/client-runtime/bot-inbox";
import {
  normalizeBotEntryPlacement,
  resolveEffectiveBotPetStyle as resolveBotPetStyleWithOverrides,
  resolveEnvironmentMachineKind,
  type BotPetStyle,
  type BotRouterOverviewSnapshot,
  type CanonicalBotEntryPlacement,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ServerSettings,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import {
  listBotTargets,
  localizedBotName,
  resolveBotTarget,
  summarizeBotStatus,
} from "../../lib/bot";
import {
  filterVisibleEnvironmentIds,
  useGlobalEnvironmentFilter,
} from "../../lib/globalEnvironmentFilter";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useQuietThreadShells, useServerConfigs } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { deriveBotPetVisualState, type BotPetVisualState } from "./botPetState";

export interface BotEnvironmentOverviewEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly settings: ServerSettings;
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly loading: boolean;
  readonly botName: string;
  readonly effectivePetStyle: BotPetStyle;
}

export interface AllEnvironmentsBotData {
  readonly targets: readonly BotEnvironmentOverviewEntry[];
  readonly activeTarget: BotEnvironmentOverviewEntry | null;
  readonly placement: CanonicalBotEntryPlacement;
  readonly effectivePetStyle: BotPetStyle;
  readonly visualState: BotPetVisualState;
  readonly aggregated: MultiEnvBotInboxAggregation;
  readonly totalWorkingCount: number;
  readonly hiddenByEnvironmentFilter?: boolean;
  readonly clearEnvironmentFilter?: () => void;
  readonly refreshAll: () => void;
  readonly refreshEnvironment: (environmentId: EnvironmentId) => void;
}

const allConnectedBotOverviewsAtom = Atom.make((get) => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const entries = new Map<
    EnvironmentId,
    { readonly data: BotRouterOverviewSnapshot | null; readonly waiting: boolean }
  >();
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected") continue;
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config?.settings.botEnabled !== true) continue;
    const result = get(serverEnvironment.botRouterOverview({ environmentId, input: {} }));
    entries.set(environmentId, {
      data: AsyncResult.getOrElse(result, () => null),
      waiting: result.waiting,
    });
  }
  return entries;
}).pipe(Atom.withLabel("web-bot:all-connected-overviews"));

export function resolveEffectiveBotPetStyle(
  clientOverride: BotPetStyle | null | undefined,
  envPetStyle: BotPetStyle | null | undefined,
  options?: {
    readonly environmentId?: EnvironmentId | null | undefined;
    readonly envOverrides?: Readonly<Record<string, BotPetStyle>> | null | undefined;
  },
): BotPetStyle {
  return resolveBotPetStyleWithOverrides({
    environmentId: options?.environmentId,
    envOverrides: options?.envOverrides,
    globalOverride: clientOverride,
    envDefault: envPetStyle,
  });
}

export function useActiveBotEntryPlacement(
  preferredEnvironmentId?: EnvironmentId | null | undefined,
): CanonicalBotEntryPlacement | null {
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  const resolved = resolveBotTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: preferredEnvironmentId ?? primaryEnvironmentId,
  });
  if (resolved === null) return null;
  return normalizeBotEntryPlacement(resolved.settings.botEntryPlacement);
}

export function useAllEnvironmentsBotData(options?: {
  readonly preferredEnvironmentId?: EnvironmentId | null | undefined;
  readonly celebrating?: boolean | undefined;
}): AllEnvironmentsBotData {
  const m = useMessages();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const serverConfigs = useServerConfigs();
  const knownEnvironmentIds = [
    ...new Set([
      ...environments.map((environment) => environment.environmentId),
      ...connectedEnvironmentIds,
    ]),
  ];
  const { excludedEnvironmentIds, clearEnvironmentFilter } =
    useGlobalEnvironmentFilter(knownEnvironmentIds);
  const visibleConnectedEnvironmentIds = filterVisibleEnvironmentIds(
    connectedEnvironmentIds,
    excludedEnvironmentIds,
  );
  const visibleThreads = useQuietThreadShells();
  const clientPetStyleOverride = useClientSettings((settings) => settings.botPetStyleOverride);
  const clientPetStyleOverridesByEnv = useClientSettings(
    (settings) => settings.botPetStyleOverridesByEnv,
  );
  const overviewByEnv = useAtomValue(allConnectedBotOverviewsAtom);

  const allBotTargets = listBotTargets({ connectedEnvironmentIds, serverConfigs });
  const botTargets = listBotTargets({
    connectedEnvironmentIds: visibleConnectedEnvironmentIds,
    serverConfigs,
  });
  const hiddenByEnvironmentFilter = allBotTargets.length > 0 && botTargets.length === 0;
  const preferredId = options?.preferredEnvironmentId ?? primaryEnvironmentId;
  const resolvedPrimary = resolveBotTarget({
    connectedEnvironmentIds: visibleConnectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: preferredId,
  });

  const targets: BotEnvironmentOverviewEntry[] = botTargets.map((candidate) => {
    const raw = overviewByEnv.get(candidate.environmentId);
    const reconciled = reconcileBotRouterOverviewWithShells(
      raw?.data ?? null,
      candidate.environmentId,
      visibleThreads,
    );
    const label =
      environments.find((env) => env.environmentId === candidate.environmentId)?.label ??
      String(candidate.environmentId);
    const machineKind = resolveEnvironmentMachineKind(
      serverConfigs.get(candidate.environmentId) ?? null,
    );
    return {
      environmentId: candidate.environmentId,
      label,
      machineKind,
      settings: candidate.settings,
      overview: reconciled,
      loading: raw?.waiting === true && reconciled === null,
      botName: localizedBotName(candidate.settings.botName, m),
      effectivePetStyle: resolveEffectiveBotPetStyle(
        clientPetStyleOverride,
        candidate.settings.botPetStyle,
        {
          environmentId: candidate.environmentId,
          envOverrides: clientPetStyleOverridesByEnv,
        },
      ),
    };
  });

  const activeTarget =
    (resolvedPrimary !== null
      ? targets.find((candidate) => candidate.environmentId === resolvedPrimary.environmentId)
      : undefined) ??
    targets[0] ??
    null;

  const aggregated = aggregateMultiEnvBotInbox(
    targets.map((entry) => ({
      environmentId: entry.environmentId,
      environmentLabel: entry.label,
      overview: entry.overview,
    })),
  );

  let totalSupervisedWorkingCount = 0;
  let anyBotWorking = false;
  let fallbackPendingCount = 0;
  for (const entry of targets) {
    const summary = summarizeBotStatus({
      environmentId: entry.environmentId,
      settings: entry.settings,
      threads: visibleThreads,
    });
    if (summary.botWorking) anyBotWorking = true;
    totalSupervisedWorkingCount += summary.workingSupervisedCount;
    if (entry.overview === null) {
      fallbackPendingCount += summary.pendingSupervisedCount + (summary.botNeedsInput ? 1 : 0);
    }
  }
  const totalWorkingCount = Math.max(aggregated.totalRunningLaneCount, totalSupervisedWorkingCount);

  const effectivePendingCount = aggregated.totalPendingCount + fallbackPendingCount;
  const visualState = deriveBotPetVisualState({
    online: targets.length > 0,
    stuck: aggregated.hasDanger,
    pendingCount: effectivePendingCount,
    working: anyBotWorking || totalWorkingCount > 0,
    celebrating: options?.celebrating === true,
  });

  const placement = normalizeBotEntryPlacement(activeTarget?.settings.botEntryPlacement);
  const effectivePetStyle = resolveEffectiveBotPetStyle(
    clientPetStyleOverride,
    activeTarget?.settings.botPetStyle,
    {
      environmentId: activeTarget?.environmentId,
      envOverrides: clientPetStyleOverridesByEnv,
    },
  );

  const refreshEnvironment = (environmentId: EnvironmentId) => {
    appAtomRegistry.refresh(serverEnvironment.botRouterOverview({ environmentId, input: {} }));
  };
  const refreshAll = () => {
    for (const entry of targets) {
      refreshEnvironment(entry.environmentId);
    }
  };

  return {
    targets,
    activeTarget,
    placement,
    effectivePetStyle,
    visualState,
    aggregated,
    totalWorkingCount,
    hiddenByEnvironmentFilter,
    clearEnvironmentFilter,
    refreshAll,
    refreshEnvironment,
  };
}
