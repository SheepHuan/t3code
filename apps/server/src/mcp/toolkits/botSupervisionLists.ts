import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as ServerSettings from "../../serverSettings.ts";

type UpdateBotSupervisionLists =
  ServerSettings.ServerSettingsService["Service"]["updateBotSupervisionLists"];

interface BotSupervisionLists {
  readonly botWatchedThreadIds: ReadonlyArray<ThreadId>;
  readonly botExcludedThreadIds: ReadonlyArray<ThreadId>;
}

export function readOptionalUpdateBotSupervisionLists(service: {
  readonly updateBotSupervisionLists: UpdateBotSupervisionLists;
}): UpdateBotSupervisionLists | null {
  try {
    const method = service.updateBotSupervisionLists;
    return typeof method === "function" && !Effect.isEffect(method) ? method : null;
  } catch {
    return null;
  }
}

export function watchBotLaunchedThreadInSettings(input: {
  readonly settingsService: Pick<
    ServerSettings.ServerSettingsService["Service"],
    "getSettings" | "updateSettings" | "updateBotSupervisionLists"
  >;
  readonly currentSettings?: BotSupervisionLists | null | undefined;
  readonly threadId: ThreadId;
}) {
  const mutateLists = (latest: BotSupervisionLists) => {
    const nextWatched = latest.botWatchedThreadIds.includes(input.threadId)
      ? latest.botWatchedThreadIds
      : [...latest.botWatchedThreadIds, input.threadId];
    const nextExcluded = latest.botExcludedThreadIds.filter((id) => id !== input.threadId);
    if (
      nextWatched.length === latest.botWatchedThreadIds.length &&
      nextExcluded.length === latest.botExcludedThreadIds.length
    ) {
      return null;
    }
    return { botWatchedThreadIds: nextWatched, botExcludedThreadIds: nextExcluded };
  };
  return Effect.gen(function* () {
    const updateBotSupervisionLists = readOptionalUpdateBotSupervisionLists(input.settingsService);
    if (updateBotSupervisionLists !== null) {
      yield* updateBotSupervisionLists(mutateLists).pipe(Effect.ignore);
      return;
    }
    const currentSettings =
      input.currentSettings !== undefined
        ? input.currentSettings
        : yield* input.settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const patch = currentSettings === null ? null : mutateLists(currentSettings);
    if (patch !== null) {
      yield* input.settingsService.updateSettings(patch).pipe(Effect.ignore);
    }
  });
}
