import type { AppBarMenuItem } from "../../../components/ui/AppBar.types";
import type { HomeFilterSheetShelfCounts } from "../../home/HomeFilterSheet";
import type { HomeListSelection } from "../../home/home-list-filter-menu";

/** The header of the workspace thread list, on Home and in the sidebar column. */
export interface WorkspaceListHeaderProps {
  /** Spoken for the brand title, such as "T3 Code, Threads". */
  readonly accessibilityLabel: string;
  /** The connection status beside the title opens environment settings. */
  readonly onOpenEnvironments: () => void;
  readonly search: {
    readonly value: string;
    readonly onChangeText: (value: string) => void;
    readonly placeholder: string;
    readonly accessibilityLabel: string;
  };
  /**
   * The thread list's environment and project scopes. The sidebar shows them in the title.
   */
  readonly selection?: HomeListSelection;
  readonly shelfCounts?: HomeFilterSheetShelfCounts;
  readonly searchMessages?: boolean;
  readonly onToggleSearchMessages?: () => void;
  /** Additional actions in the Android Home overflow. */
  readonly homeActions?: ReadonlyArray<AppBarMenuItem>;
  /** Any filters left besides the scope menus. Nothing renders when it is empty. */
  readonly filter?: {
    readonly customized: boolean;
    readonly items: ReadonlyArray<AppBarMenuItem>;
  };
  /** iOS: a settings button. Android reaches Settings from the workspace navigation. */
  readonly onOpenSettings?: () => void;
  /** Android: primary action to create a new thread from the top bar without occluding bottom navigation. */
  readonly onStartNewTask?: () => void;
  /**
   * Set when the list is the workspace's sidebar column, which draws its own bar on iOS. Without
   * it the iOS workspace root's toolbar draws the list's bar and search.
   */
  readonly sidebar?: {
    readonly width: number;
    readonly visible: boolean;
    readonly onRequestVisibility: () => void;
  };
}

export function workspaceListFilterIcon(customized: boolean) {
  return customized
    ? "line.3.horizontal.decrease.circle.fill"
    : "line.3.horizontal.decrease.circle";
}
