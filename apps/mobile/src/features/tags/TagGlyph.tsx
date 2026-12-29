import type { CuratedTagIconName, TagIconName } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";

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
  readonly size?: number;
  readonly tintColorClassName?: string;
}) {
  return (
    <SymbolView
      name={resolveTagSymbolName(props.icon)}
      size={props.size ?? 14}
      tintColorClassName={props.tintColorClassName ?? "accent-icon-muted"}
      type="monochrome"
    />
  );
}
