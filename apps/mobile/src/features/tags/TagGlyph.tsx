import type { CuratedTagIconName, ProjectIconColor, TagIconName } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { projectIconColorClassNames } from "../../lib/projectIcon";

export interface MobileTagColorOption {
  readonly value: ProjectIconColor;
  readonly label: string | Msg;
  readonly swatchClassName: string;
}

export const TAG_COLOR_OPTIONS: ReadonlyArray<MobileTagColorOption> = [
  {
    value: "gray",
    label: msg({ context: "colour name, tag colour" })`Gray`,
    swatchClassName: "bg-gray-500",
  },
  {
    value: "red",
    label: msg({ context: "colour name, tag colour" })`Red`,
    swatchClassName: "bg-red-500",
  },
  {
    value: "orange",
    label: msg({ context: "colour name, tag colour" })`Orange`,
    swatchClassName: "bg-orange-500",
  },
  {
    value: "amber",
    label: msg({ context: "colour name, tag colour" })`Amber`,
    swatchClassName: "bg-amber-500",
  },
  {
    value: "yellow",
    label: msg({ context: "colour name, tag colour" })`Yellow`,
    swatchClassName: "bg-yellow-500",
  },
  {
    value: "lime",
    label: msg({ context: "colour name, tag colour" })`Lime`,
    swatchClassName: "bg-lime-500",
  },
  {
    value: "green",
    label: msg({ context: "colour name, tag colour" })`Green`,
    swatchClassName: "bg-green-500",
  },
  {
    value: "emerald",
    label: msg({ context: "colour name, tag colour" })`Emerald`,
    swatchClassName: "bg-emerald-500",
  },
  {
    value: "teal",
    label: msg({ context: "colour name, tag colour" })`Teal`,
    swatchClassName: "bg-teal-500",
  },
  {
    value: "cyan",
    label: msg({ context: "colour name, tag colour" })`Cyan`,
    swatchClassName: "bg-cyan-500",
  },
  {
    value: "sky",
    label: msg({ context: "colour name, tag colour" })`Sky`,
    swatchClassName: "bg-sky-500",
  },
  {
    value: "blue",
    label: msg({ context: "colour name, tag colour" })`Blue`,
    swatchClassName: "bg-blue-500",
  },
  {
    value: "indigo",
    label: msg({ context: "colour name, tag colour" })`Indigo`,
    swatchClassName: "bg-indigo-500",
  },
  {
    value: "violet",
    label: msg({ context: "colour name, tag colour" })`Violet`,
    swatchClassName: "bg-violet-500",
  },
  {
    value: "purple",
    label: msg({ context: "colour name, tag colour" })`Purple`,
    swatchClassName: "bg-purple-500",
  },
  {
    value: "fuchsia",
    label: msg({ context: "colour name, tag colour" })`Fuchsia`,
    swatchClassName: "bg-fuchsia-500",
  },
  {
    value: "pink",
    label: msg({ context: "colour name, tag colour" })`Pink`,
    swatchClassName: "bg-pink-500",
  },
  {
    value: "rose",
    label: msg({ context: "colour name, tag colour" })`Rose`,
    swatchClassName: "bg-rose-500",
  },
];

const DEFAULT_TAG_COLOR_SEQUENCE: ReadonlyArray<ProjectIconColor> = [
  "blue",
  "emerald",
  "amber",
  "violet",
  "cyan",
  "rose",
  "indigo",
  "teal",
];

export function nextDefaultTagColor(existingCount: number): ProjectIconColor {
  return DEFAULT_TAG_COLOR_SEQUENCE[existingCount % DEFAULT_TAG_COLOR_SEQUENCE.length] ?? "blue";
}

export function tagColorTintClassName(
  color: ProjectIconColor | null | undefined,
): string | undefined {
  if (color == null || color === "gray") return undefined;
  return projectIconColorClassNames(color).tint;
}

export function tagColorBadgeBackgroundClassName(
  color: ProjectIconColor | null | undefined,
): string {
  if (color == null || color === "gray") return "bg-subtle";
  return projectIconColorClassNames(color).background;
}

const CURATED_TAG_SYMBOL_BY_ICON: Record<CuratedTagIconName, AppSymbolName> = {
  compass: "tag.compass",
  terminal: "terminal",
  "code-2": "chevron.left.forwardslash.chevron.right",
  layers: "tag.layers",
  server: "server.rack",
  database: "internaldrive",
  cloud: "cloud",
  globe: "globe",
  smartphone: "iphone",
  monitor: "desktopcomputer",
  bot: "robot",
  brain: "brain",
  rocket: "tag.rocket",
  box: "cube",
  wrench: "wrench.and.screwdriver",
  "flask-conical": "flask",
  "shield-check": "checkmark.shield",
  "book-open": "book",
  briefcase: "briefcase",
  target: "target",
  zap: "bolt",
  network: "point.3.connected.trianglepath.dotted",
  star: "star",
};

export interface MobileTagIconOption {
  readonly value: CuratedTagIconName | null;
  readonly label: string | Msg;
  readonly symbol: AppSymbolName;
}

export const TAG_ICON_OPTIONS: ReadonlyArray<MobileTagIconOption> = [
  {
    value: null,
    label: msg({ context: "tag icon option, default hash" })`Default (#)`,
    symbol: "number",
  },
  {
    value: "compass",
    label: msg({ context: "tag icon option" })`Compass`,
    symbol: "tag.compass",
  },
  {
    value: "terminal",
    label: msg({ context: "tag icon option" })`Terminal`,
    symbol: "terminal",
  },
  {
    value: "code-2",
    label: msg({ context: "tag icon option" })`Code`,
    symbol: "chevron.left.forwardslash.chevron.right",
  },
  {
    value: "layers",
    label: msg({ context: "tag icon option" })`Layers`,
    symbol: "tag.layers",
  },
  {
    value: "server",
    label: msg({ context: "tag icon option" })`Server`,
    symbol: "server.rack",
  },
  {
    value: "database",
    label: msg({ context: "tag icon option" })`Database`,
    symbol: "internaldrive",
  },
  {
    value: "cloud",
    label: msg({ context: "tag icon option" })`Cloud`,
    symbol: "cloud",
  },
  {
    value: "globe",
    label: msg({ context: "tag icon option" })`Globe`,
    symbol: "globe",
  },
  {
    value: "smartphone",
    label: msg({ context: "tag icon option" })`Mobile`,
    symbol: "iphone",
  },
  {
    value: "monitor",
    label: msg({ context: "tag icon option" })`Desktop`,
    symbol: "desktopcomputer",
  },
  {
    value: "bot",
    label: msg({ context: "tag icon option" })`Agent`,
    symbol: "robot",
  },
  {
    value: "brain",
    label: msg({ context: "tag icon option" })`AI`,
    symbol: "brain",
  },
  {
    value: "rocket",
    label: msg({ context: "tag icon option" })`Launch`,
    symbol: "tag.rocket",
  },
  {
    value: "box",
    label: msg({ context: "tag icon option" })`Package`,
    symbol: "cube",
  },
  {
    value: "wrench",
    label: msg({ context: "tag icon option" })`Tools`,
    symbol: "wrench.and.screwdriver",
  },
  {
    value: "flask-conical",
    label: msg({ context: "tag icon option" })`Experiments`,
    symbol: "flask",
  },
  {
    value: "shield-check",
    label: msg({ context: "tag icon option" })`Security`,
    symbol: "checkmark.shield",
  },
  {
    value: "book-open",
    label: msg({ context: "tag icon option" })`Docs`,
    symbol: "book",
  },
  {
    value: "briefcase",
    label: msg({ context: "tag icon option" })`Work`,
    symbol: "briefcase",
  },
  {
    value: "target",
    label: msg({ context: "tag icon option" })`Goals`,
    symbol: "target",
  },
  {
    value: "zap",
    label: msg({ context: "tag icon option" })`Performance`,
    symbol: "bolt",
  },
  {
    value: "network",
    label: msg({ context: "tag icon option" })`Network`,
    symbol: "point.3.connected.trianglepath.dotted",
  },
  {
    value: "star",
    label: msg({ context: "tag icon option" })`Core`,
    symbol: "star",
  },
];

export function resolveTagSymbolName(icon: TagIconName | null | undefined): AppSymbolName {
  if (!icon) return "number";
  return CURATED_TAG_SYMBOL_BY_ICON[icon as CuratedTagIconName] ?? "number";
}

export function TagGlyph(props: {
  readonly icon?: TagIconName | null | undefined;
  readonly color?: ProjectIconColor | null | undefined;
  readonly monochrome?: boolean | undefined;
  readonly size?: number;
  readonly tintColorClassName?: string;
}) {
  const tint = props.monochrome ? undefined : tagColorTintClassName(props.color);
  return (
    <SymbolView
      name={resolveTagSymbolName(props.icon)}
      size={props.size ?? 14}
      tintColorClassName={tint ?? props.tintColorClassName ?? "accent-icon-muted"}
      type="monochrome"
    />
  );
}
