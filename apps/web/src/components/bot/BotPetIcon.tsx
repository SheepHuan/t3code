import { useAtomValue } from "@effect/atom-react";
import {
  BOT_PET_SPRITESHEET_COLS,
  BOT_PET_SPRITESHEET_V2_ROWS,
  isBotPetStyle,
  parseCustomBotPetId,
  resolveEffectiveBotPetStyle,
  type BotPetPackState,
  type BotPetSpriteSheetAnimation,
  type BotPetSpriteSheetLayout,
  type BotPetStyle,
  type EnvironmentId,
  type ServerSettings,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import hakimiIdleUrl from "../../assets/bot-pets/hakimi-idle.webp";
import hakimiSheetUrl from "../../assets/bot-pets/hakimi-sheet.webp";
import { useClientSettings } from "../../hooks/useSettings";
import type { BotIndicatorState } from "../../lib/bot";
import { cn } from "../../lib/utils";
import { useCustomBotPetPackUrls } from "../../state/botPets";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { BotPetSprite } from "./BotPetSprite";
import { indicatorToPetVisualState, type BotPetVisualState } from "./botPetState";

const BUILTIN_HAKIMI_SPRITE_LAYOUT: BotPetSpriteSheetLayout = {
  cols: BOT_PET_SPRITESHEET_COLS,
  rows: BOT_PET_SPRITESHEET_V2_ROWS,
};

const EMPTY_SERVER_SETTINGS_ATOM = Atom.make<ServerSettings | null>(null).pipe(
  Atom.withLabel("web-bot:pet-empty-settings"),
);

const EMPTY_PET_STYLE_ATOM = Atom.make<BotPetStyle | null>(null).pipe(
  Atom.withLabel("web-bot:pet-empty-style"),
);

const activeEnvBotPetStyleAtom = Atom.make((get): BotPetStyle | null => {
  const primaryId = get(primaryEnvironmentIdAtom);
  if (primaryId !== null) {
    const primarySettings = get(serverEnvironment.settingsValueAtom(primaryId));
    if (primarySettings?.botEnabled === true) {
      return primarySettings.botPetStyle;
    }
  }
  const configs = get(environmentServerConfigsAtom);
  for (const config of configs.values()) {
    if (config.settings.botEnabled === true) {
      return config.settings.botPetStyle;
    }
  }
  return primaryId !== null
    ? (get(serverEnvironment.settingsValueAtom(primaryId))?.botPetStyle ?? null)
    : null;
}).pipe(Atom.withLabel("web-bot:active-env-pet-style"));

function DeweyPetGlyph({
  visualState,
  hideCornerCue = false,
  className,
}: {
  readonly visualState: BotPetVisualState;
  readonly hideCornerCue?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const bodyOpacity = visualState === "offline" ? 0.42 : 1;
  const bodyPath =
    visualState === "attention"
      ? "M 4.5 14.6 C 4.5 10.0 4.9 5.3 6.2 3.2 C 7.1 2.0 8.7 3.4 9.6 6.2 C 10.8 5.8 13.2 5.8 14.4 6.2 C 15.3 3.4 16.9 2.0 17.8 3.2 C 19.1 5.3 19.5 10.0 19.5 14.6 C 19.5 18.2 17.6 20.2 15.0 20.4 L 9.0 20.4 C 6.4 20.2 4.5 18.2 4.5 14.6 Z"
      : "M 4.5 14.6 C 4.5 10.2 4.9 6.2 6.2 4.3 C 7.1 3.1 8.7 4.2 9.6 6.4 C 10.8 6.0 13.2 6.0 14.4 6.4 C 15.3 4.2 16.9 3.1 17.8 4.3 C 19.1 6.2 19.5 10.2 19.5 14.6 C 19.5 18.2 17.6 20.2 15.0 20.4 L 9.0 20.4 C 6.4 20.2 4.5 18.2 4.5 14.6 Z";

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      className={cn("size-4 shrink-0", className)}
    >
      <g opacity={bodyOpacity}>
        <path
          d="M 18.7 18.4 C 21.0 18.3 21.8 16.4 20.9 14.9"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
        <path d={bodyPath} fill="currentColor" />
        <rect
          x="7.2"
          y="19.1"
          width="3.4"
          height="2.4"
          rx="1.2"
          fill="currentColor"
          stroke="var(--background)"
          strokeWidth="0.9"
        />
        <rect
          x="13.4"
          y="19.1"
          width="3.4"
          height="2.4"
          rx="1.2"
          fill="currentColor"
          stroke="var(--background)"
          strokeWidth="0.9"
        />
        {visualState === "offline" ? (
          <path
            d="M 8.1 13.0 H 10.3 M 13.7 13.0 H 15.9"
            stroke="var(--background)"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        ) : visualState === "stuck" ? (
          <>
            <path
              d="M 8.2 11.8 L 10.2 13.8 M 10.2 11.8 L 8.2 13.8 M 13.8 11.8 L 15.8 13.8 M 15.8 11.8 L 13.8 13.8"
              stroke="var(--background)"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
            <path
              d="M 11.0 15.5 Q 12 14.7 13.0 15.5"
              stroke="var(--background)"
              strokeWidth="1.2"
              strokeLinecap="round"
              opacity="0.85"
            />
            <rect x="10.4" y="16.9" width="3.2" height="1.3" rx="0.65" fill="var(--destructive)" />
          </>
        ) : visualState === "attention" ? (
          <>
            <circle cx="9.2" cy="12.5" r="1.45" fill="var(--background)" />
            <circle cx="14.8" cy="12.5" r="1.45" fill="var(--background)" />
            <circle cx="12" cy="15.0" r="0.95" fill="var(--background)" opacity="0.9" />
          </>
        ) : visualState === "celebrate" ? (
          <>
            <path
              d="M 8.0 13.2 Q 9.2 11.6 10.4 13.2 M 13.6 13.2 Q 14.8 11.6 16.0 13.2"
              stroke="var(--background)"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
            <path
              d="M 10.9 14.7 Q 12 15.9 13.1 14.7"
              stroke="var(--background)"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </>
        ) : visualState === "working" ? (
          <>
            <rect x="8.1" y="11.9" width="2.2" height="1.8" rx="0.9" fill="var(--background)" />
            <rect x="13.7" y="11.9" width="2.2" height="1.8" rx="0.9" fill="var(--background)" />
            <rect x="10.2" y="16.8" width="3.6" height="1.4" rx="0.7" fill="var(--info)" />
          </>
        ) : (
          <>
            <ellipse cx="9.2" cy="12.8" rx="1.15" ry="1.3" fill="var(--background)" />
            <ellipse cx="14.8" cy="12.8" rx="1.15" ry="1.3" fill="var(--background)" />
            <path
              d="M 11.2 14.7 Q 12 15.4 12.8 14.7"
              stroke="var(--background)"
              strokeWidth="1.2"
              strokeLinecap="round"
              opacity="0.85"
            />
          </>
        )}
      </g>
      {!hideCornerCue && visualState === "working" ? (
        <circle
          cx="20.2"
          cy="4.4"
          r="2.1"
          fill="var(--info)"
          stroke="var(--background)"
          strokeWidth="1"
        />
      ) : null}
      {!hideCornerCue && visualState === "attention" ? (
        <>
          <rect x="19.3" y="2.0" width="2.2" height="4.4" rx="1.1" fill="var(--warning)" />
          <circle cx="20.4" cy="8.1" r="1.1" fill="var(--warning)" />
        </>
      ) : null}
      {!hideCornerCue && visualState === "stuck" ? (
        <circle
          cx="20.2"
          cy="4.4"
          r="2.2"
          fill="var(--destructive)"
          stroke="var(--background)"
          strokeWidth="1"
        />
      ) : null}
      {!hideCornerCue && visualState === "celebrate" ? (
        <>
          <path
            d="M 2.8 4.4 L 3.4 3.0 L 4.0 4.4 L 5.4 5.0 L 4.0 5.6 L 3.4 7.0 L 2.8 5.6 L 1.4 5.0 Z"
            fill="var(--success)"
          />
          <circle cx="20.6" cy="4.2" r="1.4" fill="var(--success)" />
        </>
      ) : null}
    </svg>
  );
}

function PixelCatGlyph({
  visualState,
  hideCornerCue = false,
  className,
}: {
  readonly visualState: BotPetVisualState;
  readonly hideCornerCue?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const accent =
    visualState === "stuck"
      ? "var(--destructive)"
      : visualState === "attention"
        ? "var(--warning)"
        : visualState === "celebrate"
          ? "var(--success)"
          : visualState === "working"
            ? "var(--info)"
            : "var(--muted-foreground)";
  const earsY = visualState === "attention" ? 1 : 2;
  const bodyOpacity = visualState === "offline" ? 0.42 : 1;

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      shapeRendering="crispEdges"
      className={cn("size-4 shrink-0", className)}
    >
      <g opacity={bodyOpacity}>
        <rect x="3" y={earsY} width="2" height="3" fill="currentColor" />
        <rect x="11" y={earsY} width="2" height="3" fill="currentColor" />
        <rect x="3" y="5" width="10" height="7" fill="currentColor" />
        <rect x="4" y="12" width="8" height="2" fill="currentColor" />
        <rect x="4" y="14" width="2" height="1" fill="currentColor" />
        <rect x="10" y="14" width="2" height="1" fill="currentColor" />
        <rect x="13" y="10" width="2" height="2" fill="currentColor" />
        {visualState === "idle" || visualState === "offline" ? (
          <>
            <rect x="5" y="8" width="2" height="1" fill="var(--background)" />
            <rect x="9" y="8" width="2" height="1" fill="var(--background)" />
          </>
        ) : visualState === "stuck" ? (
          <>
            <rect x="5" y="7" width="1" height="1" fill="var(--background)" />
            <rect x="6" y="8" width="1" height="1" fill="var(--background)" />
            <rect x="9" y="8" width="1" height="1" fill="var(--background)" />
            <rect x="10" y="7" width="1" height="1" fill="var(--background)" />
            <rect x="6" y="12" width="4" height="1" fill={accent} />
          </>
        ) : visualState === "celebrate" ? (
          <>
            <rect x="5" y="7" width="2" height="1" fill="var(--background)" />
            <rect x="9" y="7" width="2" height="1" fill="var(--background)" />
            <rect x="7" y="9" width="2" height="1" fill="var(--background)" />
          </>
        ) : (
          <>
            <rect x="5" y="7" width="1" height="2" fill="var(--background)" />
            <rect x="10" y="7" width="1" height="2" fill="var(--background)" />
          </>
        )}
        {visualState === "celebrate" ? null : (
          <rect x="7" y="9" width="2" height="1" fill="var(--background)" opacity="0.65" />
        )}
      </g>
      {visualState === "working" ? <rect x="6" y="12" width="4" height="1" fill={accent} /> : null}
      {!hideCornerCue && visualState === "working" ? (
        <rect x="14" y="2" width="2" height="2" fill={accent} />
      ) : null}
      {!hideCornerCue && visualState === "attention" ? (
        <>
          <rect x="14" y="1" width="2" height="3" fill={accent} />
          <rect x="14" y="5" width="2" height="1" fill={accent} />
        </>
      ) : null}
      {!hideCornerCue && visualState === "stuck" ? (
        <rect x="14" y="2" width="2" height="2" fill={accent} />
      ) : null}
      {!hideCornerCue && visualState === "celebrate" ? (
        <>
          <rect x="1" y="2" width="1" height="1" fill={accent} />
          <rect x="14" y="2" width="1" height="1" fill={accent} />
        </>
      ) : null}
    </svg>
  );
}

export function BotPetIcon({
  petStyle,
  environmentId,
  status = "idle",
  visualState,
  hideCornerCue = false,
  animated = false,
  interactive = false,
  jumpNonce = 0,
  overrideSpriteAnimation,
  className,
  iconClassName,
  spriteIconClassName,
}: {
  readonly petStyle?: BotPetStyle | undefined;
  readonly environmentId?: EnvironmentId | null | undefined;
  readonly status?: BotIndicatorState;
  readonly visualState?: BotPetVisualState | undefined;
  /** Suppresses the top-right status cue when an external badge already occupies that corner. */
  readonly hideCornerCue?: boolean | undefined;
  /** Enables discrete frame animation when the active custom pet is a sprite sheet. */
  readonly animated?: boolean | undefined;
  /** Enables hover waving, click jumping, and v2 cursor tracking on animated sprite-sheet pets. */
  readonly interactive?: boolean | undefined;
  /** Increment to trigger a one-shot jump animation on an interactive sprite-sheet pet. */
  readonly jumpNonce?: number | undefined;
  readonly overrideSpriteAnimation?: BotPetSpriteSheetAnimation | undefined;
  readonly className?: string;
  readonly iconClassName?: string;
  readonly spriteIconClassName?: string;
}) {
  const clientPetStyleOverride = useClientSettings((settings) => settings.botPetStyleOverride);
  const clientPetStyleOverridesByEnv = useClientSettings(
    (settings) => settings.botPetStyleOverridesByEnv,
  );
  const primaryEnvironmentId = useAtomValue(primaryEnvironmentIdAtom);
  const effectiveEnvId = environmentId ?? primaryEnvironmentId;
  const envSettings = useAtomValue(
    petStyle !== undefined || environmentId == null
      ? EMPTY_SERVER_SETTINGS_ATOM
      : serverEnvironment.settingsValueAtom(environmentId),
  );
  const fallbackEnvPetStyle = useAtomValue(
    petStyle !== undefined || environmentId != null
      ? EMPTY_PET_STYLE_ATOM
      : activeEnvBotPetStyleAtom,
  );
  const resolvedState = visualState ?? indicatorToPetVisualState(status);
  const rawEnvDefault = envSettings?.botPetStyle ?? fallbackEnvPetStyle;
  const resolvedStyle: BotPetStyle = resolveEffectiveBotPetStyle({
    explicitStyle: petStyle,
    environmentId: effectiveEnvId,
    envOverrides: clientPetStyleOverridesByEnv,
    globalOverride: clientPetStyleOverride,
    envDefault: isBotPetStyle(rawEnvDefault) ? rawEnvDefault : null,
  });
  const customPetId = parseCustomBotPetId(resolvedStyle);
  const customPackUrls = useCustomBotPetPackUrls(customPetId);
  const packStateKey: BotPetPackState = resolvedState === "offline" ? "idle" : resolvedState;
  const builtinHakimi = resolvedStyle === "hakimi";
  const spriteSheetUrl = builtinHakimi
    ? animated
      ? hakimiSheetUrl
      : null
    : animated && customPackUrls?.format === "spritesheet"
      ? (customPackUrls.sheetUrl ?? null)
      : null;
  const spriteLayout = builtinHakimi ? BUILTIN_HAKIMI_SPRITE_LAYOUT : customPackUrls?.spriteLayout;
  const staticImageUrl = builtinHakimi
    ? hakimiIdleUrl
    : customPetId !== null
      ? (customPackUrls?.byState[packStateKey] ?? customPackUrls?.byState.idle ?? hakimiIdleUrl)
      : null;

  return (
    <span
      data-bot-pet-state={resolvedState}
      data-bot-pet-style={resolvedStyle}
      className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
    >
      {spriteSheetUrl !== null ? (
        <BotPetSprite
          sheetUrl={spriteSheetUrl}
          layout={spriteLayout}
          visualState={resolvedState}
          interactive={interactive}
          jumpNonce={jumpNonce}
          overrideAnimation={overrideSpriteAnimation}
          className={spriteIconClassName ?? iconClassName}
        />
      ) : staticImageUrl !== null ? (
        <img
          src={staticImageUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          className={cn(
            "size-4 shrink-0 object-contain select-none",
            resolvedState === "offline" && "opacity-45",
            iconClassName,
          )}
        />
      ) : resolvedStyle === "pixel_cat" ? (
        <PixelCatGlyph
          visualState={resolvedState}
          hideCornerCue={hideCornerCue}
          className={iconClassName}
        />
      ) : (
        <DeweyPetGlyph
          visualState={resolvedState}
          hideCornerCue={hideCornerCue}
          className={iconClassName}
        />
      )}
    </span>
  );
}
