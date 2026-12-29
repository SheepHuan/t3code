import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, type ServerSettingsPatch, type ThreadId } from "@t3tools/contracts";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useBarOverlap } from "../../components/ui/useBarInset";
import { cn } from "../../lib/cn";
import { useActiveBotTargets, useAllConnectedBotOverviews } from "../../state/bot";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { appendComposerDraftText, getComposerDraftSnapshot } from "../../state/use-composer-drafts";
import { BotInboxCard, BotSettledReceiptRow } from "./BotInboxCard";
import {
  DEFAULT_BOT_NAME_MSG,
  buildMobileBriefActiveThreads,
  formatMobileCompactAge,
  localizedBotName,
  type ActiveBotTarget,
  type MobileBriefThreadStatus,
} from "./bot.logic";
import { useMobileMultiEnvBotInboxActions } from "./useMobileMultiEnvBotInboxActions";

const BRIEF_THREAD_DOT: Readonly<Record<MobileBriefThreadStatus, string>> = {
  attention: "bg-warning-foreground",
  failed: "bg-danger-foreground",
  running: "bg-adaptive-emerald-600-400",
  idle: "bg-foreground-muted/45",
};

type BriefSheetTab = "decisions" | "active" | "brain";

function BriefTabButton(props: {
  readonly label: string;
  readonly count?: number | undefined;
  readonly selected: boolean;
  readonly tone?: "warning" | "neutral" | undefined;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="tab"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className={cn(
        "min-h-9 flex-1 flex-row items-center justify-center gap-1.5 rounded-lg px-2 py-1.5",
        props.selected ? "bg-card shadow-xs" : "active:opacity-70",
      )}
    >
      <Text
        numberOfLines={1}
        className={cn(
          "text-xs",
          props.selected
            ? "font-t3-semibold text-foreground"
            : "font-t3-medium text-foreground-muted",
        )}
      >
        {props.label}
      </Text>
      {props.count !== undefined && props.count > 0 ? (
        <Text
          className={cn(
            "rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
            props.tone === "warning"
              ? "bg-warning/20 text-warning-foreground"
              : "bg-subtle text-foreground-muted",
          )}
        >
          {props.count}
        </Text>
      ) : null}
    </Pressable>
  );
}

function BriefSectionHeader(props: {
  readonly index: string;
  readonly title: string;
  readonly count?: number | undefined;
  readonly tone?: "warning" | "neutral" | undefined;
}) {
  return (
    <View className="flex-row items-center gap-2">
      <Text className="font-mono text-2xs text-foreground-muted tabular-nums">{props.index}</Text>
      <Text className="text-sm font-t3-semibold text-foreground">{props.title}</Text>
      {props.count !== undefined && props.count > 0 ? (
        <Text
          className={cn(
            "rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
            props.tone === "warning"
              ? "bg-warning/20 text-warning-foreground"
              : "bg-subtle text-foreground-muted",
          )}
        >
          {props.count}
        </Text>
      ) : null}
    </View>
  );
}

export interface BotBriefSheetProps {
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly currentThreadId?: ThreadId | null | undefined;
  readonly onClose: () => void;
  readonly onOpenThread: (threadId: ThreadId, environmentId: EnvironmentId) => void;
  readonly onOpenMemory: (environmentId: EnvironmentId) => void;
  readonly onOpenSettings: (environmentId: EnvironmentId) => void;
  readonly onSelectEnvironment?: ((environmentId: EnvironmentId) => void) | undefined;
}

/**
 * Unified multi-machine Daily Brief bottom sheet over Bot: surfaces cross-machine pending calls,
 * active supervised threads, per-machine autonomy toggles, and a quick cross-machine handoff bar.
 */
export function BotBriefSheet(props: BotBriefSheetProps) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const barOverlap = useBarOverlap();

  const targets = useActiveBotTargets();
  const machineKindByEnvId = new Map(
    targets.map((target) => [target.environmentId, target.machineKind ?? "server"]),
  );
  const overviewsByEnv = useAllConnectedBotOverviews();
  const threadShells = useQuietThreadShells();
  const projects = useProjects();

  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });

  const [filterEnvironmentId, setFilterEnvironmentId] = useState<EnvironmentId | null>(null);
  const [handoffEnvironmentId, setHandoffEnvironmentId] = useState<EnvironmentId | null>(
    props.activeEnvironmentId,
  );
  const [handoffDraft, setHandoffDraft] = useState("");
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [toggleBusyKey, setToggleBusyKey] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<BriefSheetTab>("decisions");
  const [optimisticSettings, setOptimisticSettings] = useState<
    Readonly<
      Record<
        string,
        Partial<Pick<ActiveBotTarget["settings"], "botGlobalSupervision" | "botAutoRemediate">>
      >
    >
  >({});

  const isMultiMachine = targets.length >= 2;
  const validFilterEnvId =
    isMultiMachine &&
    filterEnvironmentId !== null &&
    targets.some((target) => target.environmentId === filterEnvironmentId)
      ? filterEnvironmentId
      : null;
  const showAllMachines = isMultiMachine && validFilterEnvId === null;
  const filteredTargets =
    validFilterEnvId === null
      ? targets
      : targets.filter((target) => target.environmentId === validFilterEnvId);

  const dispatchTarget: ActiveBotTarget | null =
    (validFilterEnvId !== null
      ? targets.find((target) => target.environmentId === validFilterEnvId)
      : handoffEnvironmentId !== null
        ? targets.find((target) => target.environmentId === handoffEnvironmentId)
        : undefined) ??
    (props.activeEnvironmentId !== null
      ? targets.find((target) => target.environmentId === props.activeEnvironmentId)
      : undefined) ??
    targets[0] ??
    null;

  const openThreadAndClose = (threadId: ThreadId, environmentId?: EnvironmentId) => {
    const resolvedEnv = environmentId ?? dispatchTarget?.environmentId ?? props.activeEnvironmentId;
    props.onClose();
    if (resolvedEnv !== null) {
      props.onOpenThread(threadId, resolvedEnv);
    }
  };

  const inbox = useMobileMultiEnvBotInboxActions({
    filterEnvironmentId: validFilterEnvId,
    onOpenThread: openThreadAndClose,
    onDismissSurface: props.onClose,
    currentThreadId: props.currentThreadId ?? null,
    currentEnvironmentId: props.activeEnvironmentId,
  });

  const activeThreads = buildMobileBriefActiveThreads({
    targets: filteredTargets,
    overviewsByEnv,
    threads: threadShells,
    projects,
  });

  const handleToggleSetting = async (
    target: ActiveBotTarget,
    key: "botGlobalSupervision" | "botAutoRemediate",
    nextValue: boolean,
  ) => {
    const busyKey = `${target.environmentId}:${key}`;
    if (
      toggleBusyKey !== null ||
      !inbox.permissionsFor(target.environmentId).canManageSupervision
    ) {
      return;
    }
    setToggleBusyKey(busyKey);
    setOptimisticSettings((current) => ({
      ...current,
      [target.environmentId]: { ...current[target.environmentId], [key]: nextValue },
    }));
    const patch: ServerSettingsPatch =
      key === "botGlobalSupervision"
        ? { botGlobalSupervision: nextValue }
        : { botAutoRemediate: nextValue };
    const result = await updateSettings({
      environmentId: target.environmentId,
      input: { patch },
    });
    setToggleBusyKey(null);
    setOptimisticSettings((current) => {
      const envPatch = current[target.environmentId];
      if (envPatch === undefined) return current;
      const nextEnv = { ...envPatch };
      delete nextEnv[key];
      const next = { ...current };
      if (Object.keys(nextEnv).length === 0) delete next[target.environmentId];
      else next[target.environmentId] = nextEnv;
      return next;
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update Bot setting`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }
  };

  const cycleHandoffTarget = () => {
    if (targets.length < 2 || dispatchTarget === null) return;
    const currentIndex = targets.findIndex(
      (target) => target.environmentId === dispatchTarget.environmentId,
    );
    const next = targets[(currentIndex + 1) % targets.length];
    if (next !== undefined) setHandoffEnvironmentId(next.environmentId);
  };

  const submitHandoff = async () => {
    const trimmed = handoffDraft.trim();
    if (trimmed === "" || dispatchTarget === null || handoffBusy) return;
    const targetEnvId = dispatchTarget.environmentId;
    let botThreadId =
      dispatchTarget.settings.botThreadId ?? overviewsByEnv.get(targetEnvId)?.botThreadId ?? null;
    if (botThreadId === null) {
      setHandoffBusy(true);
      const ensured = await ensureBot({ environmentId: targetEnvId, input: {} });
      setHandoffBusy(false);
      if (ensured._tag !== "Success") {
        if (!isAtomCommandInterrupted(ensured)) {
          Dialog.alert(
            gt`Could not send task to Bot`,
            errorDisplayMessage(squashAtomCommandFailure(ensured), m) ??
              m(msg("An error occurred.")),
          );
        }
        return;
      }
      botThreadId = ensured.value.threadId;
    }
    const draftKey = scopedThreadKey({ environmentId: targetEnvId, threadId: botThreadId });
    const existing = getComposerDraftSnapshot(draftKey).text;
    appendComposerDraftText(draftKey, existing.trim() === "" ? trimmed : `\n\n${trimmed}`);
    setHandoffDraft("");
    props.onSelectEnvironment?.(targetEnvId);
    props.onClose();
  };

  const dispatchBotName =
    dispatchTarget !== null
      ? localizedBotName(dispatchTarget.settings.botName, m)
      : m(DEFAULT_BOT_NAME_MSG);

  const handoffPlaceholder =
    dispatchTarget !== null && isMultiMachine
      ? gt`Hand off to ${{ name: dispatchBotName }} on ${{ machine: dispatchTarget.label }}…`
      : gt`Hand off a task to ${{ name: dispatchBotName }}…`;

  const toolbar =
    dispatchTarget !== null ? (
      <View
        className="gap-2 border-t border-border bg-sheet px-5 pt-2.5"
        style={{ paddingBottom: Math.max(insets.bottom, 12) }}
      >
        {showAllMachines ? (
          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-2xs text-foreground-muted">{gt`Send to machine`}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Switch handoff target: ${{ machine: dispatchTarget.label }}`}
              onPress={cycleHandoffTarget}
              className="flex-row items-center gap-1 rounded-md border border-border/60 bg-subtle px-2 py-1 active:bg-card"
            >
              <EnvironmentMachineSymbol
                kind={dispatchTarget.machineKind ?? "server"}
                size={11}
                tintColorClassName="text-foreground-muted"
              />
              <Text
                data-privacy="project"
                className="text-2xs font-t3-medium text-foreground"
                numberOfLines={1}
              >
                {dispatchTarget.label} ↻
              </Text>
            </Pressable>
          </View>
        ) : null}
        <View className="flex-row items-center gap-2">
          <AppTextInput
            accessibilityLabel={gt`Quick task handoff`}
            value={handoffDraft}
            onChangeText={setHandoffDraft}
            editable={!handoffBusy}
            placeholder={handoffPlaceholder}
            returnKeyType="send"
            textAlignVertical="center"
            onSubmitEditing={() => void submitHandoff()}
            className="min-h-[38px] min-w-0 flex-1 rounded-full border border-input-border bg-input px-4 py-1.5 text-sm text-foreground"
          />
          <Button
            label={gt`Send`}
            size="compact"
            tone="primary"
            loading={handoffBusy}
            disabled={handoffDraft.trim() === "" || handoffBusy}
            onPress={() => void submitHandoff()}
          />
        </View>
      </View>
    ) : null;

  return (
    <Sheet title={gt`Daily Brief`} onClose={props.onClose} expanded>
      <KeyboardAvoidingView automaticOffset behavior="padding" style={{ flex: 1 }}>
        <View
          className="gap-2.5 border-b border-border/50 px-5 pb-2.5"
          style={{ paddingTop: barOverlap + 12 }}
        >
          {isMultiMachine ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              accessibilityLabel={gt`Filter by machine`}
              className="shrink-0 grow-0"
              contentContainerClassName="flex-row items-center gap-1.5"
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`All machines`}
                accessibilityState={{ selected: validFilterEnvId === null }}
                onPress={() => setFilterEnvironmentId(null)}
                className={cn(
                  "min-h-8 flex-row items-center gap-1.5 rounded-md border px-2.5 py-1",
                  validFilterEnvId === null
                    ? "border-foreground bg-foreground"
                    : "border-border/60 bg-subtle active:bg-card",
                )}
              >
                <Text
                  className={cn(
                    "text-xs font-t3-medium",
                    validFilterEnvId === null ? "text-screen" : "text-foreground-muted",
                  )}
                >
                  {gt`All machines`}
                </Text>
                {inbox.aggregation.totalPendingCount > 0 ? (
                  <Text
                    className={cn(
                      "rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
                      validFilterEnvId === null
                        ? "bg-screen/20 text-screen"
                        : "bg-warning/20 text-warning-foreground",
                    )}
                  >
                    {inbox.aggregation.totalPendingCount}
                  </Text>
                ) : null}
              </Pressable>
              {targets.map((target) => {
                const selected = validFilterEnvId === target.environmentId;
                const summary = inbox.aggregation.byEnvironment.get(target.environmentId);
                const pendingCount = summary?.pendingCount ?? 0;
                const hasDanger = summary?.hasDanger === true;
                return (
                  <Pressable
                    key={target.environmentId}
                    accessibilityRole="button"
                    accessibilityLabel={
                      pendingCount > 0
                        ? gt`${{ label: target.label }}, ${{ count: pendingCount }} pending`
                        : target.label
                    }
                    accessibilityState={{ selected }}
                    onPress={() => {
                      setFilterEnvironmentId(target.environmentId);
                      setHandoffEnvironmentId(target.environmentId);
                    }}
                    className={cn(
                      "min-h-8 flex-row items-center gap-1.5 rounded-md border px-2.5 py-1",
                      selected
                        ? "border-foreground bg-foreground"
                        : "border-border/60 bg-subtle active:bg-card",
                    )}
                  >
                    <EnvironmentMachineSymbol
                      kind={target.machineKind ?? "server"}
                      size={12}
                      tintColorClassName={selected ? "text-screen" : "text-foreground-muted"}
                    />
                    <Text
                      data-privacy="project"
                      className={cn(
                        "max-w-32 text-xs font-t3-medium",
                        selected ? "text-screen" : "text-foreground-muted",
                      )}
                      numberOfLines={1}
                    >
                      {target.label}
                    </Text>
                    {hasDanger ? (
                      <View className="size-1.5 shrink-0 rounded-full bg-danger-foreground" />
                    ) : pendingCount > 0 ? (
                      <View className="size-1.5 shrink-0 rounded-full bg-warning-foreground" />
                    ) : null}
                    {pendingCount > 0 ? (
                      <Text
                        className={cn(
                          "rounded-full px-1.5 py-0.5 text-2xs font-t3-semibold tabular-nums",
                          selected
                            ? "bg-screen/20 text-screen"
                            : hasDanger
                              ? "bg-danger/20 text-danger-foreground"
                              : "bg-warning/20 text-warning-foreground",
                        )}
                      >
                        {pendingCount}
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}
          <View
            accessibilityRole="tablist"
            className="flex-row items-center gap-1 rounded-xl border border-border/60 bg-subtle p-1"
          >
            <BriefTabButton
              label={gt`Needs you`}
              count={inbox.needsYou.length}
              selected={activeTab === "decisions"}
              tone="warning"
              onPress={() => setActiveTab("decisions")}
            />
            <BriefTabButton
              label={gt`In motion`}
              count={activeThreads.length}
              selected={activeTab === "active"}
              tone="neutral"
              onPress={() => setActiveTab("active")}
            />
            <BriefTabButton
              label={gt`Brain & routines`}
              selected={activeTab === "brain"}
              onPress={() => setActiveTab("brain")}
            />
          </View>
        </View>
        <SheetScrollView
          className="flex-1"
          nestedScrollEnabled
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 16, gap: 16 }}
        >
          {activeTab === "decisions" ? (
            <View className="gap-2">
              <BriefSectionHeader
                index="01"
                title={gt`Needs you`}
                count={inbox.needsYou.length}
                tone="warning"
              />
              {inbox.needsYou.length === 0 ? (
                <Text className="py-1 text-xs text-foreground-muted">
                  {gt`All caught up. Nothing needs your call right now.`}
                </Text>
              ) : (
                <View>
                  {inbox.needsYou.map((entry) => (
                    <BotInboxCard
                      key={entry.key}
                      item={entry.item}
                      inbox={inbox.actionsFor(entry)}
                      environmentLabel={showAllMachines ? entry.environmentLabel : null}
                      environmentMachineKind={machineKindByEnvId.get(entry.environmentId)}
                      onOpenThread={(threadId) => openThreadAndClose(threadId, entry.environmentId)}
                    />
                  ))}
                </View>
              )}
              {inbox.settledReceipts.length > 0 ? (
                <View className="gap-1 pt-1">
                  <Text className="text-xs font-t3-semibold text-foreground-muted">
                    {gt`Handled`}
                  </Text>
                  {inbox.settledReceipts.map((receipt) => (
                    <BotSettledReceiptRow
                      key={receipt.id}
                      receipt={receipt}
                      showEnvironment={showAllMachines}
                      environmentMachineKind={machineKindByEnvId.get(receipt.environmentId)}
                    />
                  ))}
                </View>
              ) : null}
            </View>
          ) : activeTab === "active" ? (
            <View className="gap-2">
              <BriefSectionHeader
                index="02"
                title={gt`In motion`}
                count={activeThreads.length}
                tone="neutral"
              />
              {activeThreads.length === 0 ? (
                <Text className="py-1 text-xs text-foreground-muted">
                  {gt`No active supervised threads right now.`}
                </Text>
              ) : (
                <View>
                  {activeThreads.map((row) => {
                    const age = formatMobileCompactAge(row.updatedAt);
                    const firstPr = row.pullRequests[0];
                    const prLabel =
                      row.pullRequests.length > 0 && firstPr !== undefined
                        ? gt`${plural(
                            { count: row.pullRequests.length },
                            {
                              one: part`PR #${{ number: firstPr.number }}`,
                              other: part`${{ count: row.pullRequests.length }} PRs`,
                            },
                          )}`
                        : null;
                    return (
                      <Pressable
                        key={row.key}
                        accessibilityRole="button"
                        accessibilityLabel={row.title}
                        onPress={() => openThreadAndClose(row.threadId, row.environmentId)}
                        className="min-h-11 gap-1 border-b border-border/50 py-2.5 active:opacity-70"
                      >
                        <View className="flex-row items-center gap-2">
                          <View
                            className={cn(
                              "size-2 shrink-0 rounded-full",
                              BRIEF_THREAD_DOT[row.status],
                            )}
                          />
                          <Text
                            data-privacy="title"
                            className="min-w-0 flex-1 text-sm font-t3-medium text-foreground"
                            numberOfLines={1}
                          >
                            {row.title}
                          </Text>
                          {age !== "" ? (
                            <Text className="shrink-0 text-2xs text-foreground-muted tabular-nums">
                              {age}
                            </Text>
                          ) : null}
                        </View>
                        <View className="flex-row flex-wrap items-center gap-1.5 pl-4">
                          {showAllMachines ? (
                            <View className="flex-row items-center gap-1 rounded-md border border-border/60 bg-secondary px-1.5 py-0.5">
                              <EnvironmentMachineSymbol
                                kind={row.environmentMachineKind}
                                size={11}
                                tintColorClassName="text-foreground-muted"
                              />
                              <Text
                                data-privacy="project"
                                className="text-2xs font-t3-medium text-foreground-muted"
                                numberOfLines={1}
                              >
                                {row.environmentLabel}
                              </Text>
                            </View>
                          ) : null}
                          {row.projectTitle !== null ? (
                            <Text
                              data-privacy="project"
                              className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-foreground-muted"
                              numberOfLines={1}
                            >
                              {row.projectIsScratch ? gt`No project` : row.projectTitle}
                            </Text>
                          ) : null}
                          {prLabel !== null ? (
                            <Text className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-foreground-muted">
                              {prLabel}
                            </Text>
                          ) : null}
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              )}
            </View>
          ) : (
            <View className="gap-3">
              <BriefSectionHeader index="03" title={gt`Brain & routines`} />
              {filteredTargets.length === 0 ? (
                <Text className="py-1 text-xs text-foreground-muted">
                  {gt`Enable Bot on a connected environment in Bot settings.`}
                </Text>
              ) : (
                filteredTargets.map((target) => {
                  const canManage = inbox.permissionsFor(target.environmentId).canManageSupervision;
                  const envOptimistic = optimisticSettings[target.environmentId];
                  const globalSupervision =
                    envOptimistic?.botGlobalSupervision ?? target.settings.botGlobalSupervision;
                  const autoRemediate =
                    envOptimistic?.botAutoRemediate ?? target.settings.botAutoRemediate;
                  const targetBotName = localizedBotName(target.settings.botName, m);
                  return (
                    <View
                      key={target.environmentId}
                      className="gap-3 rounded-2xl border border-border/60 bg-card p-3.5"
                    >
                      <View className="flex-row items-center justify-between gap-2">
                        <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                          {showAllMachines ? (
                            <View className="flex-row items-center gap-1 rounded-md border border-border/60 bg-secondary px-1.5 py-0.5">
                              <EnvironmentMachineSymbol
                                kind={target.machineKind ?? "server"}
                                size={11}
                                tintColorClassName="text-foreground-muted"
                              />
                              <Text
                                data-privacy="project"
                                className="text-2xs font-t3-medium text-foreground-muted"
                                numberOfLines={1}
                              >
                                {target.label}
                              </Text>
                            </View>
                          ) : null}
                          <Text
                            className="min-w-0 flex-1 text-xs font-t3-semibold text-foreground"
                            numberOfLines={1}
                          >
                            {targetBotName}
                          </Text>
                        </View>
                      </View>
                      <View className="flex-row items-center justify-between gap-3">
                        <View className="min-w-0 flex-1">
                          <Text className="text-sm font-t3-medium text-foreground">
                            {gt`Supervise all active threads`}
                          </Text>
                          <Text className="text-2xs text-foreground-muted">
                            {gt`Watch active threads automatically unless paused.`}
                          </Text>
                        </View>
                        <ThemedSwitch
                          accessibilityLabel={
                            showAllMachines
                              ? gt`${{ machine: target.label }}: Supervise all active threads`
                              : gt`Supervise all active threads`
                          }
                          value={globalSupervision}
                          disabled={!canManage || toggleBusyKey !== null}
                          onValueChange={(value) =>
                            void handleToggleSetting(target, "botGlobalSupervision", value)
                          }
                        />
                      </View>
                      <View className="flex-row items-center justify-between gap-3 border-t border-border/50 pt-2.5">
                        <View className="min-w-0 flex-1">
                          <Text className="text-sm font-t3-medium text-foreground">
                            {gt`Auto-fix issues before reporting`}
                          </Text>
                          <Text className="text-2xs text-foreground-muted">
                            {gt`Wake coding threads to fix failing checks or review feedback.`}
                          </Text>
                        </View>
                        <ThemedSwitch
                          accessibilityLabel={
                            showAllMachines
                              ? gt`${{ machine: target.label }}: Auto-fix issues before reporting`
                              : gt`Auto-fix issues before reporting`
                          }
                          value={autoRemediate}
                          disabled={!canManage || toggleBusyKey !== null}
                          onValueChange={(value) =>
                            void handleToggleSetting(target, "botAutoRemediate", value)
                          }
                        />
                      </View>
                      <View className="flex-row flex-wrap items-center gap-2 border-t border-border/50 pt-2.5">
                        <Button
                          label={gt`Memory & instructions`}
                          size="inline"
                          tone="secondary"
                          onPress={() => {
                            props.onClose();
                            props.onOpenMemory(target.environmentId);
                          }}
                        />
                        <Button
                          label={gt`Bot settings`}
                          size="inline"
                          tone="text"
                          onPress={() => {
                            props.onClose();
                            props.onOpenSettings(target.environmentId);
                          }}
                        />
                      </View>
                    </View>
                  );
                })
              )}
            </View>
          )}
        </SheetScrollView>
        {toolbar}
      </KeyboardAvoidingView>
    </Sheet>
  );
}
