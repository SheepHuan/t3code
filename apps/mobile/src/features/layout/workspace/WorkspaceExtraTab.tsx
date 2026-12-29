import type { ReactNode } from "react";
import { type NavigationTab } from "./navigation-tab-order";
import { NativeStackScreenOptions } from "../../../native/StackHeader";
import { BotBriefHomeScreen } from "../../bot/BotBriefHomeScreen";
import { RequirementsScreen } from "../../requirements/RequirementsScreen";
import { UsageRouteScreen } from "../../usage/UsageRouteScreen";
import { WorkbenchScreen } from "../../workbench/WorkbenchScreen";
import { WorkflowsScreen } from "../../workflows/WorkflowsScreen";

export function WorkspaceExtraTab(props: {
  readonly tab: Extract<
    NavigationTab,
    "bot" | "usage" | "requirements" | "workflows" | "workbench"
  >;
  readonly headerTrailing?: ReactNode;
}) {
  return (
    <>
      <NativeStackScreenOptions options={{ headerSearchBarOptions: undefined }} />
      {props.tab === "bot" ? (
        <BotBriefHomeScreen />
      ) : props.tab === "requirements" ? (
        <RequirementsScreen workspace />
      ) : props.tab === "workbench" ? (
        <WorkbenchScreen />
      ) : props.tab === "workflows" ? (
        <WorkflowsScreen />
      ) : (
        <UsageRouteScreen workspace headerTrailing={props.headerTrailing} />
      )}
    </>
  );
}
