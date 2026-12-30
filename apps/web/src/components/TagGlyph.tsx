import type { CuratedTagIconName, ProjectIconColor, TagIconName } from "@t3tools/contracts";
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
import { PROJECT_ICON_COLORS, projectIconColorClassName } from "../projectIconColors";

export const TAG_COLOR_OPTIONS = PROJECT_ICON_COLORS;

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

const TAG_CHIP_CLASSES: Record<ProjectIconColor, string> = {
  gray: "border-border/80 bg-muted/65 text-muted-foreground",
  red: "border-red-500/20 bg-red-500/8 text-red-700 dark:border-red-400/25 dark:bg-red-400/12 dark:text-red-300",
  orange:
    "border-orange-500/20 bg-orange-500/8 text-orange-700 dark:border-orange-400/25 dark:bg-orange-400/12 dark:text-orange-300",
  amber:
    "border-amber-500/25 bg-amber-500/10 text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/12 dark:text-amber-300",
  yellow:
    "border-yellow-500/25 bg-yellow-500/10 text-yellow-800 dark:border-yellow-400/25 dark:bg-yellow-400/12 dark:text-yellow-300",
  lime: "border-lime-500/25 bg-lime-500/10 text-lime-800 dark:border-lime-400/25 dark:bg-lime-400/12 dark:text-lime-300",
  green:
    "border-green-500/20 bg-green-500/8 text-green-700 dark:border-green-400/25 dark:bg-green-400/12 dark:text-green-300",
  emerald:
    "border-emerald-500/20 bg-emerald-500/8 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/12 dark:text-emerald-300",
  teal: "border-teal-500/20 bg-teal-500/8 text-teal-700 dark:border-teal-400/25 dark:bg-teal-400/12 dark:text-teal-300",
  cyan: "border-cyan-500/20 bg-cyan-500/8 text-cyan-700 dark:border-cyan-400/25 dark:bg-cyan-400/12 dark:text-cyan-300",
  sky: "border-sky-500/20 bg-sky-500/8 text-sky-700 dark:border-sky-400/25 dark:bg-sky-400/12 dark:text-sky-300",
  blue: "border-blue-500/20 bg-blue-500/8 text-blue-700 dark:border-blue-400/25 dark:bg-blue-400/12 dark:text-blue-300",
  indigo:
    "border-indigo-500/20 bg-indigo-500/8 text-indigo-700 dark:border-indigo-400/25 dark:bg-indigo-400/12 dark:text-indigo-300",
  violet:
    "border-violet-500/20 bg-violet-500/8 text-violet-700 dark:border-violet-400/25 dark:bg-violet-400/12 dark:text-violet-300",
  purple:
    "border-purple-500/20 bg-purple-500/8 text-purple-700 dark:border-purple-400/25 dark:bg-purple-400/12 dark:text-purple-300",
  fuchsia:
    "border-fuchsia-500/20 bg-fuchsia-500/8 text-fuchsia-700 dark:border-fuchsia-400/25 dark:bg-fuchsia-400/12 dark:text-fuchsia-300",
  pink: "border-pink-500/20 bg-pink-500/8 text-pink-700 dark:border-pink-400/25 dark:bg-pink-400/12 dark:text-pink-300",
  rose: "border-rose-500/20 bg-rose-500/8 text-rose-700 dark:border-rose-400/25 dark:bg-rose-400/12 dark:text-rose-300",
};

const TAG_ICON_BADGE_CLASSES: Record<ProjectIconColor, string> = {
  gray: "bg-muted/80 text-muted-foreground",
  red: "bg-red-500/10 text-red-700 dark:bg-red-400/15 dark:text-red-400",
  orange: "bg-orange-500/10 text-orange-700 dark:bg-orange-400/15 dark:text-orange-400",
  amber: "bg-amber-500/12 text-amber-800 dark:bg-amber-400/15 dark:text-amber-400",
  yellow: "bg-yellow-500/12 text-yellow-800 dark:bg-yellow-400/15 dark:text-yellow-400",
  lime: "bg-lime-500/12 text-lime-800 dark:bg-lime-400/15 dark:text-lime-400",
  green: "bg-green-500/10 text-green-700 dark:bg-green-400/15 dark:text-green-400",
  emerald: "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-400",
  teal: "bg-teal-500/10 text-teal-700 dark:bg-teal-400/15 dark:text-teal-400",
  cyan: "bg-cyan-500/10 text-cyan-700 dark:bg-cyan-400/15 dark:text-cyan-400",
  sky: "bg-sky-500/10 text-sky-700 dark:bg-sky-400/15 dark:text-sky-400",
  blue: "bg-blue-500/10 text-blue-700 dark:bg-blue-400/15 dark:text-blue-400",
  indigo: "bg-indigo-500/10 text-indigo-600 dark:bg-indigo-400/15 dark:text-indigo-400",
  violet: "bg-violet-500/10 text-violet-600 dark:bg-violet-400/15 dark:text-violet-400",
  purple: "bg-purple-500/10 text-purple-600 dark:bg-purple-400/15 dark:text-purple-400",
  fuchsia: "bg-fuchsia-500/10 text-fuchsia-600 dark:bg-fuchsia-400/15 dark:text-fuchsia-400",
  pink: "bg-pink-500/10 text-pink-600 dark:bg-pink-400/15 dark:text-pink-400",
  rose: "bg-rose-500/10 text-rose-600 dark:bg-rose-400/15 dark:text-rose-400",
};

export function tagColorIconClassName(
  color: ProjectIconColor | null | undefined,
): string | undefined {
  if (color == null || color === "gray") return undefined;
  return projectIconColorClassName(color);
}

export function tagColorChipClassName(color: ProjectIconColor | null | undefined): string {
  return TAG_CHIP_CLASSES[color ?? "gray"];
}

export function tagColorIconBadgeClassName(color: ProjectIconColor | null | undefined): string {
  return TAG_ICON_BADGE_CLASSES[color ?? "gray"];
}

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
  color,
  monochrome = false,
  neutralClassName,
  className,
  strokeWidth = 1.8,
}: {
  readonly icon?: TagIconName | null | undefined;
  readonly color?: ProjectIconColor | null | undefined;
  readonly monochrome?: boolean | undefined;
  readonly neutralClassName?: string | undefined;
  readonly className?: string | undefined;
  readonly strokeWidth?: number | undefined;
}) {
  const colorClass = monochrome ? undefined : tagColorIconClassName(color);
  return (
    <span
      aria-hidden="true"
      data-slot="tag-glyph"
      data-tag-icon={icon ?? "hash"}
      data-tag-color={color ?? "gray"}
      className={cn(
        "inline-flex size-3.5 shrink-0 items-center justify-center",
        colorClass ?? neutralClassName,
        className,
      )}
    >
      {createElement(resolveTagIconComponent(icon), {
        strokeWidth,
        // `text-current` opts out of Button's `[&_svg:not([class*='text-'])]` monochrome override.
        className: "size-full text-current",
      })}
    </span>
  );
}
