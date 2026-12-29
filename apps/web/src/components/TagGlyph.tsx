import type { CuratedTagIconName, TagIconName } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";
import { createElement } from "react";
import {
  BookOpenIcon,
  BotIcon,
  BoxIcon,
  BrainIcon,
  BriefcaseIcon,
  CloudIcon,
  Code2Icon,
  CompassIcon,
  DatabaseIcon,
  FlaskConicalIcon,
  GlobeIcon,
  HashIcon,
  LayersIcon,
  MonitorIcon,
  NetworkIcon,
  RocketIcon,
  ServerIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  StarIcon,
  TargetIcon,
  TerminalIcon,
  WrenchIcon,
  ZapIcon,
  type LucideIcon,
} from "lucide-react";

import { cn } from "~/lib/utils";

const CURATED_TAG_ICON_COMPONENTS: Record<CuratedTagIconName, LucideIcon> = {
  compass: CompassIcon,
  terminal: TerminalIcon,
  "code-2": Code2Icon,
  layers: LayersIcon,
  server: ServerIcon,
  database: DatabaseIcon,
  cloud: CloudIcon,
  globe: GlobeIcon,
  smartphone: SmartphoneIcon,
  monitor: MonitorIcon,
  bot: BotIcon,
  brain: BrainIcon,
  rocket: RocketIcon,
  box: BoxIcon,
  wrench: WrenchIcon,
  "flask-conical": FlaskConicalIcon,
  "shield-check": ShieldCheckIcon,
  "book-open": BookOpenIcon,
  briefcase: BriefcaseIcon,
  target: TargetIcon,
  zap: ZapIcon,
  network: NetworkIcon,
  star: StarIcon,
};

export interface TagIconOption {
  readonly value: CuratedTagIconName | null;
  readonly label: string | Msg;
  readonly Icon: LucideIcon;
}

export const TAG_ICON_OPTIONS: ReadonlyArray<TagIconOption> = [
  {
    value: null,
    label: msg({ context: "tag icon option, default hash" })`Default (#)`,
    Icon: HashIcon,
  },
  {
    value: "compass",
    label: msg({ context: "tag icon option" })`Compass`,
    Icon: CompassIcon,
  },
  {
    value: "terminal",
    label: msg({ context: "tag icon option" })`Terminal`,
    Icon: TerminalIcon,
  },
  {
    value: "code-2",
    label: msg({ context: "tag icon option" })`Code`,
    Icon: Code2Icon,
  },
  {
    value: "layers",
    label: msg({ context: "tag icon option" })`Layers`,
    Icon: LayersIcon,
  },
  {
    value: "server",
    label: msg({ context: "tag icon option" })`Server`,
    Icon: ServerIcon,
  },
  {
    value: "database",
    label: msg({ context: "tag icon option" })`Database`,
    Icon: DatabaseIcon,
  },
  {
    value: "cloud",
    label: msg({ context: "tag icon option" })`Cloud`,
    Icon: CloudIcon,
  },
  {
    value: "globe",
    label: msg({ context: "tag icon option" })`Globe`,
    Icon: GlobeIcon,
  },
  {
    value: "smartphone",
    label: msg({ context: "tag icon option" })`Mobile`,
    Icon: SmartphoneIcon,
  },
  {
    value: "monitor",
    label: msg({ context: "tag icon option" })`Desktop`,
    Icon: MonitorIcon,
  },
  {
    value: "bot",
    label: msg({ context: "tag icon option" })`Agent`,
    Icon: BotIcon,
  },
  {
    value: "brain",
    label: msg({ context: "tag icon option" })`AI`,
    Icon: BrainIcon,
  },
  {
    value: "rocket",
    label: msg({ context: "tag icon option" })`Launch`,
    Icon: RocketIcon,
  },
  {
    value: "box",
    label: msg({ context: "tag icon option" })`Package`,
    Icon: BoxIcon,
  },
  {
    value: "wrench",
    label: msg({ context: "tag icon option" })`Tools`,
    Icon: WrenchIcon,
  },
  {
    value: "flask-conical",
    label: msg({ context: "tag icon option" })`Experiments`,
    Icon: FlaskConicalIcon,
  },
  {
    value: "shield-check",
    label: msg({ context: "tag icon option" })`Security`,
    Icon: ShieldCheckIcon,
  },
  {
    value: "book-open",
    label: msg({ context: "tag icon option" })`Docs`,
    Icon: BookOpenIcon,
  },
  {
    value: "briefcase",
    label: msg({ context: "tag icon option" })`Work`,
    Icon: BriefcaseIcon,
  },
  {
    value: "target",
    label: msg({ context: "tag icon option" })`Goals`,
    Icon: TargetIcon,
  },
  {
    value: "zap",
    label: msg({ context: "tag icon option" })`Performance`,
    Icon: ZapIcon,
  },
  {
    value: "network",
    label: msg({ context: "tag icon option" })`Network`,
    Icon: NetworkIcon,
  },
  {
    value: "star",
    label: msg({ context: "tag icon option" })`Core`,
    Icon: StarIcon,
  },
];

function resolveTagIconComponent(icon: TagIconName | null | undefined): LucideIcon {
  if (!icon) return HashIcon;
  return CURATED_TAG_ICON_COMPONENTS[icon as CuratedTagIconName] ?? HashIcon;
}

export function TagGlyph({
  icon,
  className,
  strokeWidth = 1.8,
}: {
  readonly icon?: TagIconName | null | undefined;
  readonly className?: string | undefined;
  readonly strokeWidth?: number | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      data-slot="tag-glyph"
      data-tag-icon={icon ?? "hash"}
      className={cn("inline-flex size-3.5 shrink-0 items-center justify-center", className)}
    >
      {createElement(resolveTagIconComponent(icon), {
        strokeWidth,
        className: "size-full",
      })}
    </span>
  );
}
