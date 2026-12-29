import {
  BOT_PET_SPRITESHEET_CELL_ASPECT,
  BOT_PET_SPRITESHEET_COLS,
  BOT_PET_SPRITESHEET_ROWS,
  BOT_PET_SPRITESHEET_V2_ROWS,
  DEFAULT_BOT_PET_STYLE,
  parseCustomBotPetId,
  type BotPetPackState,
  type BotPetSpriteSheetAnimation,
  type BotPetSpriteSheetLayout,
  type BotPetStyle,
  type CustomBotPetId,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { AccessibilityInfo, AppState, Image, View, type ImageSourcePropType } from "react-native";
import Svg, { Circle, Ellipse, G, Path, Rect, SvgXml } from "react-native-svg";

import { useCustomBotPetPack } from "../../state/botPets";

const HAKIMI_IDLE_ICON = require("../../../assets/bot-pets/hakimi-idle.webp");
const HAKIMI_SPRITE_SHEET = require("../../../assets/bot-pets/hakimi-sheet.webp");
const BUILTIN_HAKIMI_SPRITE_LAYOUT: BotPetSpriteSheetLayout = {
  cols: BOT_PET_SPRITESHEET_COLS,
  rows: BOT_PET_SPRITESHEET_V2_ROWS,
};

export type BotPetVisualState =
  | "offline"
  | "stuck"
  | "attention"
  | "working"
  | "idle"
  | "celebrate";

export interface BotPetIconProps {
  readonly petStyle?: BotPetStyle | null | undefined;
  readonly visualState?: BotPetVisualState | undefined;
  readonly animated?: boolean | undefined;
  readonly size?: number | undefined;
  readonly color?: string | undefined;
  readonly accentColor?: string | undefined;
}

function resolveStateAccent(
  visualState: BotPetVisualState,
  color: string,
  accentColor?: string,
): string {
  if (accentColor !== undefined) return accentColor;
  switch (visualState) {
    case "stuck":
      return "#ef4444";
    case "attention":
      return "#f59e0b";
    case "celebrate":
      return "#22c55e";
    case "working":
      return "#0ea5e9";
    default:
      return color;
  }
}

/**
 * Dewey mochi cat vector mark: a plump, softly rounded silhouette with translucent fill and crisp
 * stroke so it reads cleanly on light, dark, and primary-tinted mobile surfaces.
 */
function DeweyPetSvg({
  size,
  color,
  visualState,
  accent,
}: {
  readonly size: number;
  readonly color: string;
  readonly visualState: BotPetVisualState;
  readonly accent: string;
}) {
  const bodyOpacity = visualState === "offline" ? 0.45 : 1;
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <G opacity={bodyOpacity}>
        <Path
          d="M 5 10.5 C 4.4 7.8 4.8 4.6 6.4 3.8 C 7.7 3.2 9.4 4.8 10.4 5.8 C 11.4 5.5 12.6 5.5 13.6 5.8 C 14.6 4.8 16.3 3.2 17.6 3.8 C 19.2 4.6 19.6 7.8 19 10.5 C 20.6 12.2 21.2 14.5 20.6 16.8 C 19.9 19.4 16.6 20.8 12 20.8 C 7.4 20.8 4.1 19.4 3.4 16.8 C 2.8 14.5 3.4 12.2 5 10.5 Z"
          fill={color}
          fillOpacity={0.14}
          stroke={color}
          strokeWidth={1.7}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <Ellipse cx={6.5} cy={15.1} rx={1.15} ry={0.68} fill={color} fillOpacity={0.22} />
        <Ellipse cx={17.5} cy={15.1} rx={1.15} ry={0.68} fill={color} fillOpacity={0.22} />
        {visualState === "offline" ? (
          <>
            <Path d="M 7.5 13.1 H 9.9" stroke={color} strokeWidth={1.5} strokeLinecap="round" />
            <Path d="M 14.1 13.1 H 16.5" stroke={color} strokeWidth={1.5} strokeLinecap="round" />
          </>
        ) : visualState === "stuck" ? (
          <>
            <Path
              d="M 7.7 12.1 L 9.7 14.1 M 9.7 12.1 L 7.7 14.1"
              stroke={accent}
              strokeWidth={1.5}
              strokeLinecap="round"
            />
            <Path
              d="M 14.3 12.1 L 16.3 14.1 M 16.3 12.1 L 14.3 14.1"
              stroke={accent}
              strokeWidth={1.5}
              strokeLinecap="round"
            />
          </>
        ) : visualState === "celebrate" ? (
          <>
            <Path
              d="M 7.5 13.4 Q 8.7 11.7 9.9 13.4"
              stroke={accent}
              strokeWidth={1.5}
              strokeLinecap="round"
            />
            <Path
              d="M 14.1 13.4 Q 15.3 11.7 16.5 13.4"
              stroke={accent}
              strokeWidth={1.5}
              strokeLinecap="round"
            />
          </>
        ) : (
          <>
            <Circle cx={8.7} cy={12.9} r={1.2} fill={color} />
            <Circle cx={15.3} cy={12.9} r={1.2} fill={color} />
          </>
        )}
        <Path
          d="M 10.6 15.3 Q 11.3 16.1 12 15.3 Q 12.7 16.1 13.4 15.3"
          stroke={color}
          strokeWidth={1.25}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </G>
      {visualState === "working" ? (
        <Path d="M 9 18.6 H 15" stroke={accent} strokeWidth={1.6} strokeLinecap="round" />
      ) : null}
      {visualState === "attention" ? <Circle cx={20.2} cy={4.6} r={2.2} fill={accent} /> : null}
      {visualState === "stuck" ? <Circle cx={20.2} cy={4.6} r={2.2} fill={accent} /> : null}
      {visualState === "celebrate" ? (
        <>
          <Circle cx={3.2} cy={4.8} r={1.1} fill={accent} />
          <Circle cx={20.8} cy={4.8} r={1.1} fill={accent} />
        </>
      ) : null}
    </Svg>
  );
}

/**
 * 16x16 pixel cat mark matching Web's PixelCatGlyph, built from non-overlapping rects so eyes and
 * nose remain truly transparent across every surface color without SVG mask quirks.
 */
function PixelCatSvg({
  size,
  color,
  visualState,
  accent,
}: {
  readonly size: number;
  readonly color: string;
  readonly visualState: BotPetVisualState;
  readonly accent: string;
}) {
  const earsY = visualState === "attention" ? 1 : 2;
  const earHeight = 5 - earsY;
  const bodyOpacity = visualState === "offline" ? 0.42 : 1;

  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <G opacity={bodyOpacity}>
        <Rect x={3} y={earsY} width={2} height={earHeight} fill={color} />
        <Rect x={11} y={earsY} width={2} height={earHeight} fill={color} />
        <Rect x={3} y={5} width={10} height={2} fill={color} />
        {visualState === "idle" || visualState === "offline" ? (
          <>
            <Rect x={3} y={7} width={10} height={1} fill={color} />
            <Rect x={3} y={8} width={2} height={1} fill={color} />
            <Rect x={7} y={8} width={2} height={1} fill={color} />
            <Rect x={11} y={8} width={2} height={1} fill={color} />
          </>
        ) : visualState === "stuck" ? (
          <>
            <Rect x={3} y={7} width={2} height={1} fill={color} />
            <Rect x={6} y={7} width={4} height={1} fill={color} />
            <Rect x={11} y={7} width={2} height={1} fill={color} />
            <Rect x={5} y={7} width={1} height={1} fill={accent} />
            <Rect x={10} y={7} width={1} height={1} fill={accent} />
            <Rect x={3} y={8} width={3} height={1} fill={color} />
            <Rect x={7} y={8} width={2} height={1} fill={color} />
            <Rect x={10} y={8} width={3} height={1} fill={color} />
            <Rect x={6} y={8} width={1} height={1} fill={accent} />
            <Rect x={9} y={8} width={1} height={1} fill={accent} />
          </>
        ) : visualState === "celebrate" ? (
          <>
            <Rect x={3} y={7} width={2} height={1} fill={color} />
            <Rect x={7} y={7} width={2} height={1} fill={color} />
            <Rect x={11} y={7} width={2} height={1} fill={color} />
            <Rect x={5} y={7} width={2} height={1} fill={accent} />
            <Rect x={9} y={7} width={2} height={1} fill={accent} />
            <Rect x={3} y={8} width={10} height={1} fill={color} />
          </>
        ) : (
          <>
            <Rect x={3} y={7} width={2} height={2} fill={color} />
            <Rect x={6} y={7} width={4} height={2} fill={color} />
            <Rect x={11} y={7} width={2} height={2} fill={color} />
          </>
        )}
        <Rect x={3} y={9} width={4} height={1} fill={color} />
        <Rect x={9} y={9} width={4} height={1} fill={color} />
        {visualState === "celebrate" ? (
          <Rect x={7} y={9} width={2} height={1} fill={accent} />
        ) : null}
        <Rect x={3} y={10} width={10} height={2} fill={color} />
        <Rect x={4} y={12} width={8} height={2} fill={color} />
        <Rect x={13} y={10} width={2} height={2} fill={color} />
      </G>
      {visualState === "working" ? <Rect x={5} y={13} width={6} height={1} fill={accent} /> : null}
      {visualState === "attention" ? (
        <>
          <Rect x={14} y={1} width={2} height={3} fill={accent} />
          <Rect x={14} y={5} width={2} height={1} fill={accent} />
        </>
      ) : null}
      {visualState === "stuck" ? <Rect x={14} y={2} width={2} height={2} fill={accent} /> : null}
      {visualState === "celebrate" ? (
        <>
          <Rect x={1} y={2} width={1} height={1} fill={accent} />
          <Rect x={14} y={2} width={1} height={1} fill={accent} />
        </>
      ) : null}
    </Svg>
  );
}

function spriteAnimationForMobileState(visualState: BotPetVisualState): BotPetSpriteSheetAnimation {
  switch (visualState) {
    case "working":
      return "working";
    case "attention":
      return "attention";
    case "stuck":
      return "stuck";
    case "celebrate":
      return "celebrate";
    default:
      return "idle";
  }
}

function MobileBotPetSprite({
  sheetSource,
  layout,
  size,
  visualState,
}: {
  readonly sheetSource: ImageSourcePropType;
  readonly layout?: BotPetSpriteSheetLayout | undefined;
  readonly size: number;
  readonly visualState: BotPetVisualState;
}) {
  const cols = layout?.cols ?? BOT_PET_SPRITESHEET_COLS;
  const rows = layout?.rows ?? BOT_PET_SPRITESHEET_V2_ROWS;
  const [reduceMotion, setReduceMotion] = useState(false);
  const [appActive, setAppActive] = useState(() => AppState.currentState === "active");
  const [frame, setFrame] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to native Reduce Motion preference
  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (active) setReduceMotion(enabled);
      })
      .catch(() => undefined);
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (enabled) => {
      setReduceMotion(enabled);
    });
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pauses sprite timers when the mobile app leaves the foreground
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      setAppActive(nextState === "active");
    });
    return () => subscription.remove();
  }, []);

  const animation = spriteAnimationForMobileState(visualState);
  const spec = BOT_PET_SPRITESHEET_ROWS[animation];
  const canAnimate = appActive && !reduceMotion && visualState !== "offline";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- steps discrete sprite frames while active and visible
  useEffect(() => {
    if (!canAnimate || spec.frameCount <= 1) return;
    const timer = setInterval(() => {
      setFrame((prev) => (prev + 1) % spec.frameCount);
    }, spec.frameMs);
    return () => clearInterval(timer);
  }, [canAnimate, spec.frameCount, spec.frameMs]);

  const col = canAnimate ? frame % spec.frameCount : 0;
  const cellHeight = size;
  const cellWidth = Math.max(1, Math.round(size * BOT_PET_SPRITESHEET_CELL_ASPECT));
  const opacity = visualState === "offline" ? 0.45 : 1;

  return (
    <View
      style={{
        width: size,
        height: size,
        opacity,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
    >
      <View style={{ width: cellWidth, height: cellHeight, overflow: "hidden" }}>
        <Image
          source={sheetSource}
          style={{
            width: cellWidth * cols,
            height: cellHeight * rows,
            transform: [{ translateX: -col * cellWidth }, { translateY: -spec.row * cellHeight }],
          }}
          resizeMode="stretch"
          accessibilityIgnoresInvertColors
        />
      </View>
    </View>
  );
}

function CustomBotPetGraphic({
  petId,
  size,
  color,
  visualState,
  animated,
}: {
  readonly petId: CustomBotPetId;
  readonly size: number;
  readonly color: string;
  readonly visualState: BotPetVisualState;
  readonly animated: boolean;
}) {
  const pack = useCustomBotPetPack(petId);
  const packState: BotPetPackState = visualState === "offline" ? "idle" : visualState;
  const frame = pack?.byState[packState] ?? pack?.byState.idle;
  const opacity = visualState === "offline" ? 0.45 : 1;
  if (pack === null || frame === undefined) {
    return (
      <Image
        source={HAKIMI_IDLE_ICON}
        style={{ width: size, height: size, opacity }}
        resizeMode="contain"
        accessibilityIgnoresInvertColors
      />
    );
  }
  if (animated && pack.format === "spritesheet" && pack.sheet !== undefined) {
    return (
      <MobileBotPetSprite
        sheetSource={{ uri: pack.sheet }}
        layout={pack.spriteLayout}
        size={size}
        visualState={visualState}
      />
    );
  }
  if (pack.format === "webp" || pack.format === "spritesheet") {
    return (
      <Image
        source={{ uri: frame }}
        style={{ width: size, height: size, opacity }}
        resizeMode="contain"
        accessibilityIgnoresInvertColors
      />
    );
  }
  return (
    <View style={{ width: size, height: size, opacity }}>
      <SvgXml
        xml={frame}
        width={size}
        height={size}
        color={color}
        onError={() => undefined}
        fallback={
          <Image
            source={HAKIMI_IDLE_ICON}
            style={{ width: size, height: size, opacity }}
            resizeMode="contain"
            accessibilityIgnoresInvertColors
          />
        }
      />
    </View>
  );
}

export function BotPetIcon({
  petStyle,
  visualState = "idle",
  animated = false,
  size = 20,
  color = "#000000",
  accentColor,
}: BotPetIconProps) {
  const resolvedStyle: BotPetStyle = petStyle ?? DEFAULT_BOT_PET_STYLE;
  const accent = resolveStateAccent(visualState, color, accentColor);
  const customPetId = parseCustomBotPetId(resolvedStyle);

  if (resolvedStyle === "hakimi") {
    if (animated) {
      return (
        <MobileBotPetSprite
          sheetSource={HAKIMI_SPRITE_SHEET}
          layout={BUILTIN_HAKIMI_SPRITE_LAYOUT}
          size={size}
          visualState={visualState}
        />
      );
    }
    const opacity = visualState === "offline" ? 0.45 : 1;
    return (
      <Image
        source={HAKIMI_IDLE_ICON}
        style={{ width: size, height: size, opacity }}
        resizeMode="contain"
        accessibilityIgnoresInvertColors
      />
    );
  }
  if (customPetId !== null) {
    return (
      <CustomBotPetGraphic
        petId={customPetId}
        size={size}
        color={color}
        visualState={visualState}
        animated={animated}
      />
    );
  }
  if (resolvedStyle === "pixel_cat") {
    return <PixelCatSvg size={size} color={color} visualState={visualState} accent={accent} />;
  }
  return <DeweyPetSvg size={size} color={color} visualState={visualState} accent={accent} />;
}
