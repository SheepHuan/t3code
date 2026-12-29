import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import type { WorkspaceEnvironment } from "../../state/workspaceModel";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";

/**
 * Minimal New Task header: Back + title on the left and tappable environment status pill on the
 * right (avoiding duplicate folder/git icons already surfaced in the hero and context chips).
 */
export function DraftThreadHeader(props: {
  readonly environmentLabel?: string | null;
  readonly connectionState?: WorkspaceEnvironment["connectionState"];
  readonly showsOffline?: boolean;
  readonly environmentLocked?: boolean;
  readonly onChooseEnvironment?: () => void;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const goBack = useWorkspaceBackNavigation();
  const connected = props.connectionState === "connected";
  const showsOffline = props.showsOffline ?? !connected;
  const envLabel = props.environmentLabel?.trim() ?? "";

  return (
    <AppBar
      title={t("New thread")}
      onBackToList={goBack}
      hideBottomBorder
      trailing={
        envLabel.length > 0 && props.onChooseEnvironment ? (
          <View className="pr-2">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                showsOffline
                  ? gt`Choose environment, ${{ label: envLabel }}, Offline`
                  : connected
                    ? gt`Choose environment, ${{ label: envLabel }}, Connected`
                    : undefined
              }
              accessibilityState={{ disabled: props.environmentLocked }}
              disabled={props.environmentLocked}
              onPress={props.onChooseEnvironment}
              className={cn(
                "min-h-[44px] min-w-[44px] justify-center active:opacity-75 android:min-h-[48px] android:min-w-[48px]",
                props.environmentLocked && "opacity-55",
              )}
            >
              <View className="h-8 flex-row items-center gap-1.5 rounded-lg border border-border bg-subtle px-2.5">
                {connected || showsOffline ? (
                  <View
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      connected ? "bg-adaptive-emerald-600-400" : "bg-danger-foreground",
                    )}
                  />
                ) : null}
                <Text
                  numberOfLines={1}
                  className="max-w-32 text-xs font-t3-semibold text-foreground"
                >
                  {envLabel}
                </Text>
                {!props.environmentLocked ? (
                  <SymbolView
                    name="chevron.down"
                    size={11}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                ) : null}
              </View>
            </Pressable>
          </View>
        ) : undefined
      }
    />
  );
}
