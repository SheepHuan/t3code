import type { EnvironmentId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react-native";
import { useMemo } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useActiveBotTargets, useAllConnectedBotOverviews } from "../../state/bot";
import { useQuietThreadShells } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { buildMobileCrossMachinePendingSummary, type CrossMachinePendingTarget } from "./bot.logic";

export interface MobileBotQueueSummary {
  readonly count: number;
  readonly firstTitle: string | null;
  readonly danger: boolean;
  readonly totalPendingCount: number;
  readonly otherPendingCount: number;
  readonly otherMachineCount: number;
  readonly otherHasDanger: boolean;
  readonly primaryOtherTarget: CrossMachinePendingTarget | null;
}

const EMPTY_QUEUE_SUMMARY: MobileBotQueueSummary = {
  count: 0,
  firstTitle: null,
  danger: false,
  totalPendingCount: 0,
  otherPendingCount: 0,
  otherMachineCount: 0,
  otherHasDanger: false,
  primaryOtherTarget: null,
};

/** Pending-decision summary for the compact queue banner, including connected sibling machines. */
export function useBotQueueSummary(
  environmentId: EnvironmentId | null,
  enabled: boolean,
): MobileBotQueueSummary {
  const querying = enabled && environmentId !== null;
  const botTargets = useActiveBotTargets(querying);
  const allConnectedOverviews = useAllConnectedBotOverviews(querying);
  const threadShells = useQuietThreadShells(querying);
  const overviewQuery = useEnvironmentQuery(
    querying && environmentId !== null
      ? serverEnvironment.botRouterOverview({ environmentId, input: {} })
      : null,
  );
  return useMemo(() => {
    if (!querying) return EMPTY_QUEUE_SUMMARY;
    const summary = buildMobileCrossMachinePendingSummary({
      targets: botTargets,
      activeEnvironmentId: environmentId,
      overviewsByEnv: allConnectedOverviews,
      activeOverviewOverride: overviewQuery.data,
      threadShells,
    });
    return {
      count: summary.localPendingCount,
      firstTitle: summary.localFirstTitle,
      danger: summary.localHasDanger,
      totalPendingCount: summary.totalPendingCount,
      otherPendingCount: summary.otherPendingCount,
      otherMachineCount: summary.otherMachineCount,
      otherHasDanger: summary.otherHasDanger,
      primaryOtherTarget: summary.primaryOtherTarget,
    };
  }, [
    allConnectedOverviews,
    botTargets,
    environmentId,
    overviewQuery.data,
    querying,
    threadShells,
  ]);
}

/**
 * Compact banner below the AppBar: surfaces pending decisions on the current machine and a
 * one-tap cross-machine switch cue whenever another connected machine needs attention.
 */
export function BotQueueBanner(props: {
  readonly count: number;
  readonly firstTitle: string | null;
  readonly danger?: boolean | undefined;
  readonly onPress: () => void;
  readonly otherPendingCount?: number | undefined;
  readonly otherMachineCount?: number | undefined;
  readonly otherHasDanger?: boolean | undefined;
  readonly primaryOtherTarget?: CrossMachinePendingTarget | null | undefined;
  readonly onSwitchEnvironment?: ((environmentId: EnvironmentId) => void) | undefined;
  readonly onOpenBrief?: (() => void) | undefined;
}) {
  const gt = useGT();
  const otherPendingCount = props.otherPendingCount ?? 0;
  const otherMachineCount = props.otherMachineCount ?? (props.primaryOtherTarget != null ? 1 : 0);
  const showLocal = props.count > 0;
  const showOther =
    otherPendingCount > 0 &&
    props.primaryOtherTarget != null &&
    (props.onSwitchEnvironment != null || props.onOpenBrief != null);
  if (!showLocal && !showOther) return null;

  const target = props.primaryOtherTarget ?? null;
  const otherHeadline =
    target === null
      ? null
      : showLocal
        ? otherMachineCount > 1
          ? gt`${plural(
              { count: otherPendingCount },
              {
                one: part`${{ count: otherPendingCount }} more across ${{ machines: otherMachineCount }} machines`,
                other: part`${{ count: otherPendingCount }} more across ${{ machines: otherMachineCount }} machines`,
              },
            )}`
          : gt`${plural(
              { count: otherPendingCount },
              {
                one: part`${{ count: otherPendingCount }} more on ${{ machine: target.environmentLabel }}`,
                other: part`${{ count: otherPendingCount }} more on ${{ machine: target.environmentLabel }}`,
              },
            )}`
        : otherMachineCount > 1
          ? gt`${plural(
              { count: otherPendingCount },
              {
                one: part`${{ count: otherPendingCount }} needs your call across ${{ machines: otherMachineCount }} machines`,
                other: part`${{ count: otherPendingCount }} need your call across ${{ machines: otherMachineCount }} machines`,
              },
            )}`
          : gt`${plural(
              { count: otherPendingCount },
              {
                one: part`${{ count: otherPendingCount }} needs your call on ${{ machine: target.environmentLabel }}`,
                other: part`${{ count: otherPendingCount }} need your call on ${{ machine: target.environmentLabel }}`,
              },
            )}`;
  const otherDetail =
    target === null ? null : otherMachineCount > 1 ? target.environmentLabel : target.firstTitle;
  const otherAccessibilityLabel =
    target === null
      ? undefined
      : otherMachineCount > 1
        ? gt`Switch to ${{ machine: target.environmentLabel }}, ${{ count: otherPendingCount }} pending across ${{ machines: otherMachineCount }} machines`
        : gt`Switch to ${{ machine: target.environmentLabel }} to review ${{ count: otherPendingCount }} pending`;

  return (
    <View className="border-b border-border/60 bg-card">
      {showLocal ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            props.firstTitle === null
              ? gt`${{ count: props.count }} needs your call`
              : gt`${{ count: props.count }} needs your call: ${{ title: props.firstTitle }}`
          }
          onPress={props.onPress}
          className="min-h-11 flex-row items-center gap-2 px-4 py-2 active:bg-subtle"
        >
          <View
            className={`size-2 shrink-0 rounded-full ${
              props.danger === true ? "bg-danger-foreground" : "bg-warning-foreground"
            }`}
          />
          <Text className="shrink-0 text-xs font-t3-semibold text-foreground">
            {gt`${plural(
              { count: props.count },
              {
                one: part`${{ count: props.count }} needs your call`,
                other: part`${{ count: props.count }} need your call`,
              },
            )}`}
          </Text>
          {props.firstTitle !== null ? (
            <>
              <Text className="shrink-0 text-xs text-foreground-muted">·</Text>
              <Text
                data-privacy="title"
                className="min-w-0 flex-1 text-xs text-foreground-muted"
                numberOfLines={1}
              >
                {props.firstTitle}
              </Text>
            </>
          ) : (
            <View className="flex-1" />
          )}
          <Text className="shrink-0 text-xs font-t3-medium text-primary-text">{gt`Review`} ›</Text>
        </Pressable>
      ) : null}
      {showOther && target !== null ? (
        props.onOpenBrief != null ? (
          <View
            className={`min-h-11 flex-row items-center gap-2 px-4 py-1 ${
              showLocal ? "border-t border-border/50" : ""
            }`}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                otherMachineCount > 1
                  ? gt`Open Daily Brief for ${{ count: otherPendingCount }} pending across ${{ machines: otherMachineCount }} machines`
                  : gt`Open Daily Brief for ${{ count: otherPendingCount }} pending on ${{ machine: target.environmentLabel }}`
              }
              onPress={props.onOpenBrief}
              className="min-h-11 min-w-0 flex-1 flex-row items-center gap-2 py-1 active:bg-subtle"
            >
              <View
                className={`size-2 shrink-0 rounded-full ${
                  props.otherHasDanger === true || target.hasDanger
                    ? "bg-danger-foreground"
                    : "bg-warning-foreground"
                }`}
              />
              <Text className="shrink-0 text-xs font-t3-semibold text-foreground">
                {otherHeadline}
              </Text>
              {otherDetail !== null ? (
                <>
                  <Text className="shrink-0 text-xs text-foreground-muted">·</Text>
                  <Text
                    data-privacy={otherMachineCount > 1 ? "project" : "title"}
                    className="min-w-0 flex-1 text-xs text-foreground-muted"
                    numberOfLines={1}
                  >
                    {otherDetail}
                  </Text>
                </>
              ) : (
                <View className="flex-1" />
              )}
              <Text className="shrink-0 text-xs font-t3-medium text-primary-text">
                {gt`Brief`} ›
              </Text>
            </Pressable>
            {props.onSwitchEnvironment != null ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={otherAccessibilityLabel}
                onPress={() => props.onSwitchEnvironment?.(target.environmentId)}
                className="min-h-9 shrink-0 items-center justify-center rounded-full bg-subtle px-2.5 active:opacity-70"
              >
                <Text className="text-2xs font-t3-medium text-foreground-muted">{gt`Switch`}</Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={otherAccessibilityLabel}
            onPress={() => props.onSwitchEnvironment?.(target.environmentId)}
            className={`min-h-11 flex-row items-center gap-2 px-4 py-2 active:bg-subtle ${
              showLocal ? "border-t border-border/50" : ""
            }`}
          >
            <View
              className={`size-2 shrink-0 rounded-full ${
                props.otherHasDanger === true || target.hasDanger
                  ? "bg-danger-foreground"
                  : "bg-warning-foreground"
              }`}
            />
            <Text className="shrink-0 text-xs font-t3-semibold text-foreground">
              {otherHeadline}
            </Text>
            {otherDetail !== null ? (
              <>
                <Text className="shrink-0 text-xs text-foreground-muted">·</Text>
                <Text
                  data-privacy={otherMachineCount > 1 ? "project" : "title"}
                  className="min-w-0 flex-1 text-xs text-foreground-muted"
                  numberOfLines={1}
                >
                  {otherDetail}
                </Text>
              </>
            ) : (
              <View className="flex-1" />
            )}
            <Text className="shrink-0 text-xs font-t3-medium text-primary-text">
              {gt`Switch`} ›
            </Text>
          </Pressable>
        )
      ) : null}
    </View>
  );
}
