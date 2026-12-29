import { Pressable, StyleSheet } from "react-native";

import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { SymbolView } from "./AppSymbol";
import { AppText as Text } from "./AppText";
import type { FloatingActionButtonProps } from "./FloatingActionButton.types";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

export function FloatingActionButton(props: FloatingActionButtonProps) {
  const { themeAppearance } = useAppearancePreferences();
  const { scale, iconSize: standardIconSize, fabSize, largeFabSize } = useAndroidControlSizing();
  const buttonSize = props.variant === "large" ? largeFabSize : fabSize;
  const primary = props.tone === "primary";
  const extended = props.variant === "extended" && props.expanded !== false;
  const iconSize =
    props.variant === "large" ? Math.round(28 * scale) : Math.min(20, standardIconSize);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      className={cn(
        "flex-row items-center justify-center active:opacity-85",
        primary ? "bg-foreground" : "border border-border bg-screen",
        props.className,
      )}
      style={[
        {
          minWidth: buttonSize,
          height: buttonSize,
          borderRadius: 14,
          paddingHorizontal: extended ? 16 : 0,
          gap: extended ? 8 : 0,
          borderWidth: primary ? StyleSheet.hairlineWidth : 1,
          elevation: 2,
          shadowColor: "#000000",
          shadowOpacity: themeAppearance === "dark" ? 0.28 : 0.1,
          shadowRadius: 6,
          shadowOffset: { width: 0, height: 2 },
        },
        props.style,
      ]}
    >
      <SymbolView
        name={props.icon}
        size={iconSize}
        tintColorClassName={primary ? "accent-screen" : "accent-foreground"}
        type="monochrome"
      />
      {extended ? (
        <Text
          numberOfLines={1}
          className={cn("text-sm font-t3-semibold", primary ? "text-screen" : "text-foreground")}
        >
          {props.label}
        </Text>
      ) : null}
    </Pressable>
  );
}
