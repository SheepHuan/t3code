import { NativeThemeHost } from "./NativeThemeHost.android";
import {
  Box,
  Column,
  DropdownMenu,
  DropdownMenuItem,
  HorizontalDivider,
  IconButton,
  RNHostView,
  Row,
  Text,
} from "@expo/ui/jetpack-compose";
import {
  defaultMinSize,
  fillMaxWidth,
  padding,
  semantics,
  size,
  weight,
  width,
} from "@expo/ui/jetpack-compose/modifiers";
import type { MenuAction } from "@react-native-menu/menu";
import { useGT } from "gt-react-native";
import { Fragment, type ReactNode } from "react";
import { Pressable } from "react-native";
import { resolveScaledTextRole } from "../../lib/appearancePreferences";

import { useAndroidControlSizing } from "./useAndroidControlSizing";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import type { MenuPopupProps } from "./MenuPopup";
import type { PopupMenuAction } from "./menuActionItems";
import { isAppSymbolName, SymbolView, type AppSymbolName } from "./AppSymbol.android";

// The Compose glyph host consumes touches; run the action here and keep accessibility on the row.
function MenuIcon(props: {
  readonly name: AppSymbolName;
  readonly size: number;
  readonly color?: MenuAction["imageColor"];
  readonly tone?: "default" | "muted" | "chevron" | "selected" | "destructive";
  readonly onPress: () => void;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
}) {
  const tintClass = props.disabled
    ? "accent-icon-subtle"
    : props.destructive || props.tone === "destructive"
      ? "accent-danger-foreground"
      : props.tone === "chevron"
        ? "accent-chevron"
        : props.tone === "muted"
          ? "accent-icon-muted"
          : props.tone === "selected"
            ? "accent-foreground"
            : "accent-icon";
  return (
    <RNHostView matchContents modifiers={[size(props.size, props.size)]}>
      <Pressable
        accessible={false}
        focusable={false}
        disabled={props.disabled}
        onPress={props.onPress}
        style={{ width: props.size, height: props.size }}
        importantForAccessibility="no-hide-descendants"
      >
        <SymbolView
          name={props.name}
          size={props.size}
          type="monochrome"
          {...(typeof props.color === "string" && !props.disabled
            ? { tintColor: props.color }
            : { tintColorClassName: tintClass })}
        />
      </Pressable>
    </RNHostView>
  );
}

const MENU_CORNER_RADIUS = 14;

function visibleSubactions(action: PopupMenuAction): PopupMenuAction[] {
  return (action.subactions ?? []).filter((item) => !item.attributes?.hidden);
}

function summaryUnitWidth(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  // Wide East Asian / emoji glyphs take roughly double the horizontal advance of Latin chars.
  return code > 0x2e7f ? 2 : 1;
}

function formatTrailingSummary(summary: string, maxUnits = 12): string {
  const trimmed = summary.trim();
  const chars = Array.from(trimmed);
  let used = 0;
  let cutIndex = chars.length;
  for (let i = 0; i < chars.length; i += 1) {
    const next = used + summaryUnitWidth(chars[i]!);
    if (next > maxUnits) {
      cutIndex = i;
      break;
    }
    used = next;
  }
  if (cutIndex === chars.length) return trimmed;
  // Reserve ~1 unit for the ellipsis when truncating.
  while (cutIndex > 1 && used + 1 > maxUnits) {
    cutIndex -= 1;
    used -= summaryUnitWidth(chars[cutIndex]!);
  }
  return `${chars.slice(0, cutIndex).join("").trimEnd()}…`;
}

export function MenuPopupItems(
  props: Pick<MenuPopupProps, "menuWidth" | "actions" | "title" | "parent" | "onPress" | "onBack">,
) {
  const gt = useGT();
  const { appearance, fontFamilies, themeVariables: colors } = useAppearancePreferences();
  const { scale, menuItemHeight } = useAndroidControlSizing();
  const leadingIconSize = Math.round(18 * scale);
  const quickActionIconSize = Math.round(20 * scale);
  const chevronSize = Math.round(14 * scale);
  const checkmarkSize = Math.round(16 * scale);
  const backIconSize = Math.round(17 * scale);
  const baseBody = resolveScaledTextRole("body", appearance.baseFontSize);
  const titleFontSize = Math.max(14, baseBody.fontSize - 1);
  const body = {
    fontSize: titleFontSize,
    lineHeight: Math.round(titleFontSize * 1.35),
    fontFamily: fontFamilies.regular,
  };
  const selectedFontFamily =
    fontFamilies.medium && fontFamilies.medium !== fontFamilies.regular
      ? fontFamilies.medium
      : (fontFamilies.semibold ?? fontFamilies.regular);
  const selectedBody = {
    ...body,
    fontFamily: selectedFontFamily,
    fontWeight: "500" as const,
  };
  const headerTitleStyle = {
    ...body,
    fontFamily: fontFamilies.semibold ?? fontFamilies.medium ?? fontFamilies.regular,
    fontWeight: "600" as const,
  };
  const caption = {
    ...resolveScaledTextRole("caption", appearance.baseFontSize),
    fontFamily: fontFamilies.regular,
  };
  const foreground = colors["--color-foreground"];
  const muted = colors["--color-foreground-muted"];
  // A fixed native item height clips wrapped labels; a minimum lets each row grow.
  const itemModifiers = [width(props.menuWidth), defaultMinSize({ minHeight: menuItemHeight })];
  // Compose does not redraw a mounted row when a slot is added, only when a slot's content changes.
  const staysOpen = props.actions.some((action) => action.attributes?.keepsMenuPresented);
  // Keep every item's text aligned on a single vertical column whenever any sibling row has an icon.
  const hasAnyLeadingIcon = props.actions.some((action) => {
    if (action.attributes?.hidden) return false;
    if ((action.displayInline || action.compactSection) && action.subactions) {
      if (action.preferredElementSize === "small") return false;
      return visibleSubactions(action).some((child) =>
        Boolean(child.image && isAppSymbolName(child.image)),
      );
    }
    return Boolean(action.image && isAppSymbolName(action.image));
  });
  function renderRow(action: PopupMenuAction, index: number, compact = false) {
    const key = action.id ?? `${index}-${action.title}`;
    const hasSubactions = (action.subactions?.length ?? 0) > 0;
    const isSelected = action.state === "on";
    const trailingSummary = hasSubactions && action.subtitle ? action.subtitle : undefined;
    const formattedTrailingSummary = trailingSummary
      ? formatTrailingSummary(trailingSummary)
      : undefined;
    const belowSubtitle = !hasSubactions && action.subtitle ? action.subtitle : undefined;
    const titleOverflow =
      compact || hasSubactions || action.title.includes("…")
        ? { maxLines: 1, overflow: "ellipsis" as const }
        : undefined;
    const subtitleOverflow = compact ? { maxLines: 1, overflow: "ellipsis" as const } : undefined;
    const hasRowIcon = Boolean(action.image && isAppSymbolName(action.image));
    const fullDescription = [action.title, action.subtitle].filter(Boolean).join(", ");
    const rowModifiers = isSelected
      ? [
          ...itemModifiers,
          semantics({
            contentDescription: gt`${{ label: fullDescription }}, selected`,
          }),
        ]
      : trailingSummary
        ? [
            ...itemModifiers,
            semantics({
              contentDescription: fullDescription,
            }),
          ]
        : itemModifiers;
    const titleColor = action.attributes?.disabled
      ? muted
      : action.attributes?.destructive
        ? colors["--color-danger-foreground"]
        : foreground;
    return (
      <DropdownMenuItem
        key={key}
        enabled={!action.attributes?.disabled}
        modifiers={rowModifiers}
        onClick={() => props.onPress(action)}
      >
        {hasRowIcon && action.image && isAppSymbolName(action.image) ? (
          <DropdownMenuItem.LeadingIcon>
            <MenuIcon
              name={action.image}
              size={leadingIconSize}
              color={action.imageColor}
              tone={isSelected ? "selected" : "default"}
              onPress={() => props.onPress(action)}
              destructive={action.attributes?.destructive}
              disabled={action.attributes?.disabled}
            />
          </DropdownMenuItem.LeadingIcon>
        ) : hasAnyLeadingIcon ? (
          <DropdownMenuItem.LeadingIcon>
            <Box modifiers={[size(leadingIconSize, leadingIconSize)]} />
          </DropdownMenuItem.LeadingIcon>
        ) : null}
        <DropdownMenuItem.Text>
          {formattedTrailingSummary ? (
            <Row
              verticalAlignment="center"
              horizontalArrangement={{ spacedBy: 8 * scale }}
              modifiers={[fillMaxWidth()]}
            >
              <Text
                {...titleOverflow}
                modifiers={[weight(1)]}
                style={{ typography: "bodyLarge", ...(isSelected ? selectedBody : body) }}
                color={titleColor}
              >
                {action.title}
              </Text>
              <Text
                maxLines={1}
                overflow="ellipsis"
                color={muted}
                style={{ typography: "bodySmall", ...caption }}
              >
                {formattedTrailingSummary}
              </Text>
            </Row>
          ) : (
            <Column>
              <Text
                {...titleOverflow}
                style={{ typography: "bodyLarge", ...(isSelected ? selectedBody : body) }}
                color={titleColor}
              >
                {action.title}
              </Text>
              {belowSubtitle ? (
                <Text
                  {...subtitleOverflow}
                  color={muted}
                  style={{ typography: "bodySmall", ...caption }}
                >
                  {belowSubtitle}
                </Text>
              ) : null}
            </Column>
          )}
        </DropdownMenuItem.Text>
        {hasSubactions ? (
          <DropdownMenuItem.TrailingIcon>
            <Row
              verticalAlignment="center"
              horizontalArrangement="end"
              modifiers={[width(Math.max(Math.round(24 * scale), chevronSize))]}
            >
              <MenuIcon
                name="chevron.right"
                size={chevronSize}
                tone="chevron"
                onPress={() => props.onPress(action)}
                disabled={action.attributes?.disabled}
              />
            </Row>
          </DropdownMenuItem.TrailingIcon>
        ) : isSelected || staysOpen ? (
          <DropdownMenuItem.TrailingIcon>
            {isSelected ? (
              <Row
                verticalAlignment="center"
                horizontalArrangement="end"
                modifiers={[width(Math.max(Math.round(24 * scale), checkmarkSize))]}
              >
                <MenuIcon
                  name="checkmark"
                  size={checkmarkSize}
                  tone="selected"
                  onPress={() => props.onPress(action)}
                  disabled={action.attributes?.disabled}
                />
              </Row>
            ) : null}
          </DropdownMenuItem.TrailingIcon>
        ) : compact ? (
          <DropdownMenuItem.TrailingIcon>
            <Box
              modifiers={[size(Math.max(Math.round(24 * scale), checkmarkSize), checkmarkSize)]}
            />
          </DropdownMenuItem.TrailingIcon>
        ) : null}
      </DropdownMenuItem>
    );
  }

  function renderQuickActionStrip(items: readonly PopupMenuAction[], key: string) {
    const buttonSize = Math.min(
      menuItemHeight,
      Math.max(36 * scale, Math.floor((props.menuWidth - 8 * scale) / items.length)),
    );
    return (
      <Row
        key={key}
        horizontalArrangement="spaceEvenly"
        verticalAlignment="center"
        modifiers={[width(props.menuWidth), padding(4 * scale, 2 * scale, 4 * scale, 2 * scale)]}
      >
        {items.map((item, itemIndex) => (
          <IconButton
            key={item.id ?? `${key}-${itemIndex}-${item.title}`}
            enabled={!item.attributes?.disabled}
            onClick={() => props.onPress(item)}
            modifiers={[
              size(buttonSize, buttonSize),
              semantics({ contentDescription: item.title }),
            ]}
          >
            {item.image && isAppSymbolName(item.image) ? (
              <MenuIcon
                name={item.image}
                size={quickActionIconSize}
                color={item.imageColor}
                onPress={() => props.onPress(item)}
                destructive={item.attributes?.destructive}
                disabled={item.attributes?.disabled}
              />
            ) : null}
          </IconButton>
        ))}
      </Row>
    );
  }

  type RenderedBlock = {
    readonly key: string;
    readonly isInlineSection: boolean;
    readonly content: ReactNode;
  };
  const blocks: RenderedBlock[] = [];
  for (let index = 0; index < props.actions.length; index += 1) {
    const action = props.actions[index]!;
    if (action.attributes?.hidden) continue;
    const key = action.id ?? `${index}-${action.title}`;
    if (action.compactSection && action.subactions) {
      const visible = visibleSubactions(action);
      if (visible.length === 0) continue;
      blocks.push({
        key,
        isInlineSection: false,
        content: (
          <Fragment key={key}>
            <Text
              color={muted}
              style={{ typography: "bodySmall", ...caption, fontFamily: fontFamilies.semibold }}
              modifiers={[padding(16 * scale, 8 * scale, 16 * scale, 0)]}
            >
              {action.title}
            </Text>
            {visible.map((item, itemIndex) => renderRow(item, itemIndex, true))}
          </Fragment>
        ),
      });
      continue;
    }
    if (action.displayInline && action.subactions) {
      const visible = visibleSubactions(action);
      if (visible.length === 0) continue;
      if (action.preferredElementSize === "small") {
        blocks.push({
          key,
          isInlineSection: true,
          content: renderQuickActionStrip(visible, key),
        });
      } else {
        blocks.push({
          key,
          isInlineSection: true,
          content: (
            <Fragment key={key}>
              {action.title ? (
                <Text
                  color={muted}
                  style={{ typography: "bodySmall", ...caption, fontFamily: fontFamilies.semibold }}
                  modifiers={[padding(16 * scale, 8 * scale, 16 * scale, 2 * scale)]}
                >
                  {action.title}
                </Text>
              ) : null}
              {visible.map((item, itemIndex) => renderRow(item, itemIndex))}
            </Fragment>
          ),
        });
      }
      continue;
    }
    blocks.push({
      key,
      isInlineSection: false,
      content: renderRow(action, index),
    });
  }

  const divider = (
    <HorizontalDivider
      thickness={1}
      color={colors["--color-border-subtle"]}
      modifiers={[width(props.menuWidth), padding(12 * scale, 4 * scale, 12 * scale, 4 * scale)]}
    />
  );

  return (
    <>
      {props.parent ? (
        <>
          <DropdownMenuItem
            onClick={props.onBack}
            modifiers={[...itemModifiers, semantics({ contentDescription: gt`Navigate up` })]}
          >
            <DropdownMenuItem.LeadingIcon>
              <MenuIcon name="arrow.left" size={backIconSize} tone="muted" onPress={props.onBack} />
            </DropdownMenuItem.LeadingIcon>
            <DropdownMenuItem.Text>
              <Column>
                <Text
                  maxLines={1}
                  overflow="ellipsis"
                  color={foreground}
                  style={{ typography: "bodyLarge", ...headerTitleStyle }}
                >
                  {props.parent.title}
                </Text>
                {props.parent.subtitle ? (
                  <Text
                    maxLines={1}
                    overflow="ellipsis"
                    color={muted}
                    style={{ typography: "bodySmall", ...caption }}
                  >
                    {props.parent.subtitle}
                  </Text>
                ) : null}
              </Column>
            </DropdownMenuItem.Text>
          </DropdownMenuItem>
          {blocks.length > 0 ? divider : null}
        </>
      ) : props.title ? (
        <>
          <Text
            color={muted}
            style={{
              typography: "bodySmall",
              ...caption,
              fontFamily: fontFamilies.semibold ?? fontFamilies.medium ?? fontFamilies.regular,
            }}
            modifiers={[padding(16 * scale, 8 * scale, 16 * scale, 6 * scale)]}
          >
            {props.title}
          </Text>
          {blocks.length > 0 ? divider : null}
        </>
      ) : null}
      {blocks.map((block, blockIndex) => {
        const previous = blockIndex > 0 ? blocks[blockIndex - 1] : undefined;
        const showDivider =
          previous !== undefined && (previous.isInlineSection || block.isInlineSection);
        return (
          <Fragment key={block.key}>
            {showDivider ? divider : null}
            {block.content}
          </Fragment>
        );
      })}
    </>
  );
}

export function MenuPopup(props: MenuPopupProps) {
  const { themeVariables: colors } = useAppearancePreferences();
  const { scale } = useAndroidControlSizing();
  const items = <MenuPopupItems {...props} />;
  if (props.inline) {
    return (
      <NativeThemeHost
        ignoreSafeAreaKeyboardInsets
        matchContents
        style={{ width: props.menuWidth }}
      >
        <Column>{items}</Column>
      </NativeThemeHost>
    );
  }
  return (
    <NativeThemeHost
      ignoreSafeAreaKeyboardInsets
      style={{
        position: "absolute",
        left: props.anchor.x,
        top: props.anchor.y,
        width: props.anchor.width,
        height: props.anchor.height,
      }}
    >
      <DropdownMenu
        expanded
        onDismissRequest={props.onClose}
        color={colors["--color-card-alt"]}
        cornerRadius={MENU_CORNER_RADIUS * scale}
        shadowElevation={8}
      >
        <DropdownMenu.Trigger>
          <Box modifiers={[size(props.anchor.width, props.anchor.height)]} />
        </DropdownMenu.Trigger>
        <DropdownMenu.Items>{items}</DropdownMenu.Items>
      </DropdownMenu>
    </NativeThemeHost>
  );
}
