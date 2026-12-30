import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "../../hooks/useLocalStorage";

export const BOT_LEDGER_PREFERENCES_KEY = "t3code:bot-ledger:preferences:v1";

const BotLedgerSourceSchema = Schema.Literals([
  "all",
  "meituan",
  "github",
  "gitlab",
  "linear",
  "local",
]);

const BotLedgerLayoutSchema = Schema.Literals(["board", "list"]);

const BotLedgerPreferencesSchema = Schema.Struct({
  assigned: Schema.Boolean,
  oldestFirst: Schema.Boolean,
  source: BotLedgerSourceSchema,
  ledgerLayout: Schema.optionalKey(BotLedgerLayoutSchema),
  includeHistory: Schema.optionalKey(Schema.Boolean),
  projectIdByEnvironment: Schema.optionalKey(Schema.Record(EnvironmentId, ProjectId)),
});

type BotLedgerPreferences = typeof BotLedgerPreferencesSchema.Type;

const DEFAULT_BOT_LEDGER_PREFERENCES: BotLedgerPreferences = {
  assigned: true,
  oldestFirst: false,
  source: "all",
};

export function useBotLedgerPreferences() {
  return useLocalStorage(
    BOT_LEDGER_PREFERENCES_KEY,
    DEFAULT_BOT_LEDGER_PREFERENCES,
    BotLedgerPreferencesSchema,
  );
}

export function resolveBotLedgerAssigned(
  searchAssignee: string | undefined,
  savedAssigned: boolean,
): boolean {
  if (searchAssignee === undefined) return savedAssigned;
  return searchAssignee === "me";
}

export function withBotLedgerProjectId(
  current: BotLedgerPreferences,
  environmentId: EnvironmentId,
  projectId: ProjectId | null,
): BotLedgerPreferences {
  const { [environmentId]: _removed, ...rest } = current.projectIdByEnvironment ?? {};
  const nextByEnv = projectId ? { ...rest, [environmentId]: projectId } : rest;
  const { projectIdByEnvironment: _prev, ...base } = current;
  return Object.keys(nextByEnv).length > 0 ? { ...base, projectIdByEnvironment: nextByEnv } : base;
}

export function resetBotLedgerFilterPreferences(
  current: BotLedgerPreferences,
  environmentId: EnvironmentId,
): BotLedgerPreferences {
  const withoutProject = withBotLedgerProjectId(current, environmentId, null);
  const { includeHistory: _history, ...rest } = withoutProject;
  return {
    ...rest,
    assigned: DEFAULT_BOT_LEDGER_PREFERENCES.assigned,
    oldestFirst: DEFAULT_BOT_LEDGER_PREFERENCES.oldestFirst,
    source: DEFAULT_BOT_LEDGER_PREFERENCES.source,
  };
}
