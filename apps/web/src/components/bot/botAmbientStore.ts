import type { EnvironmentId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

export type BotAmbientTab = "decisions" | "active" | "brain";

interface BotAmbientState {
  readonly open: boolean;
  readonly activeTab: BotAmbientTab;
  readonly filterEnvironmentId: EnvironmentId | null;
  readonly focusedItemKey: string | null;
}

let state: BotAmbientState = {
  open: false,
  activeTab: "decisions",
  filterEnvironmentId: null,
  focusedItemKey: null,
};

const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): BotAmbientState {
  return state;
}

function openBotAmbientSheet(options?: {
  readonly tab?: BotAmbientTab | undefined;
  readonly filterEnvironmentId?: EnvironmentId | null | undefined;
  readonly focusedItemKey?: string | null | undefined;
}): void {
  state = {
    ...state,
    open: true,
    ...(options?.tab !== undefined ? { activeTab: options.tab } : {}),
    ...(options?.filterEnvironmentId !== undefined
      ? { filterEnvironmentId: options.filterEnvironmentId }
      : {}),
    ...(options?.focusedItemKey !== undefined ? { focusedItemKey: options.focusedItemKey } : {}),
  };
  emit();
}

export function closeBotAmbientSheet(): void {
  if (!state.open) return;
  state = { ...state, open: false };
  emit();
}

export function toggleBotAmbientSheet(options?: {
  readonly tab?: BotAmbientTab | undefined;
}): void {
  if (state.open) {
    closeBotAmbientSheet();
    return;
  }
  openBotAmbientSheet(options);
}

export function setBotAmbientTab(tab: BotAmbientTab): void {
  if (state.activeTab === tab) return;
  state = { ...state, activeTab: tab };
  emit();
}

export function setBotAmbientFilterEnvironmentId(environmentId: EnvironmentId | null): void {
  if (state.filterEnvironmentId === environmentId) return;
  state = { ...state, filterEnvironmentId: environmentId };
  emit();
}

export function useBotAmbientState(): BotAmbientState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
