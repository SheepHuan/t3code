import { useAtomSet } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { useGT, useMessages } from "gt-react";

import {
  useEnvironmentProviders,
  useEnvironments,
  useUncheckedProviders,
} from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useUiTranslation } from "~/hooks/useUiTranslation";
import { RefreshIcon } from "./ui/refresh-icon";
import {
  getProviderUpdateRunToastView,
  providerUpdateTargets,
  type ProviderUpdateRun,
  uncheckedProviderNames,
  uncheckedProvidersNote,
  updateProvidersOn,
} from "@t3tools/client-runtime/provider-update-all";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export const providerUpdateCheckFailedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("provider-update-check-failed"),
);

// `refreshModels` always drops the server's hour-long latest-version cache. `modelCatalogOnly`
// drops it only when the model manifest changed.
export function useCheckProviderUpdates(environmentIds?: readonly EnvironmentId[]) {
  const m = useMessages();
  const gt = useGT();
  const { environments } = useEnvironments();
  const selectedEnvironments = environments.filter(
    (environment) =>
      environmentIds === undefined || environmentIds.includes(environment.environmentId),
  );
  const manageableIds = useEnvironmentsWithScope(selectedEnvironments, AuthProvidersManageScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const inFlight = useRef<Promise<void> | null>(null);
  const setCheckFailed = useAtomSet(providerUpdateCheckFailedAtom);

  const check = async (quiet: boolean, reloadSecrets?: boolean) => {
    const results = await Promise.all(
      selectedEnvironments
        .filter(
          (environment) =>
            environment.connection.phase === "connected" &&
            manageableIds.has(environment.environmentId),
        )
        .map(async ({ environmentId, label }) => {
          const result = await refreshProviders({
            environmentId,
            // The pushed state lags this reply, so a check that reports failures reads the reply.
            input: {
              refreshModels: true,
              ...(reloadSecrets ? { reloadSecrets } : {}),
              ...(quiet ? {} : { omitProviders: false }),
            },
          });
          if (result._tag !== "Failure") {
            const names = quiet ? "" : uncheckedProviderNames(result.value.providers);
            return { failed: [], unchecked: names === "" ? [] : [`${label}: ${names}`] };
          }
          if (isAtomCommandInterrupted(result)) return null;
          const error = squashAtomCommandFailure(result);
          return {
            failed: [`${label}: ${thrownErrorMessage(error, m) ?? gt`Refresh failed.`}`],
            unchecked: [],
          };
        }),
    );
    const failed = results.flatMap((result) => result?.failed ?? []);
    if (failed.length > 0 || (results.length > 0 && !results.includes(null))) {
      setCheckFailed(failed.length > 0);
    }
    const lines = [...failed, ...results.flatMap((result) => result?.unchecked ?? [])];
    if (quiet || lines.length === 0) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not check provider updates`,
        description: <span className="whitespace-pre-line">{lines.join("\n")}</span>,
        data: { copyText: lines.join("\n") },
      }),
    );
  };

  // A repeat click must not start a second model rediscovery while one is running.
  return ({
    quiet = false,
    reloadSecrets,
  }: { readonly quiet?: boolean; readonly reloadSecrets?: boolean } = {}) => {
    if (inFlight.current) return inFlight.current;
    const running = check(quiet, reloadSecrets).finally(() => {
      inFlight.current = null;
    });
    inFlight.current = running;
    return running;
  };
}

export function useProviderUpdates(environmentIds?: readonly EnvironmentId[]) {
  const m = useMessages();
  const { environments } = useEnvironments();
  const selectedEnvironments = environments.filter(
    (environment) =>
      environmentIds === undefined || environmentIds.includes(environment.environmentId),
  );
  const manageableIds = useEnvironmentsWithScope(selectedEnvironments, AuthProvidersManageScope);
  const providersByEnvironment = useEnvironmentProviders();
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider, {
    reportFailure: false,
  });
  const machines = selectedEnvironments.flatMap((environment) => {
    const providers = providersByEnvironment.get(environment.environmentId) ?? [];
    if (
      environment.connection.phase !== "connected" ||
      !manageableIds.has(environment.environmentId)
    ) {
      return [];
    }
    const candidates = providerUpdateTargets(providers);
    return candidates.length > 0
      ? [{ environmentId: environment.environmentId, label: environment.label, candidates }]
      : [];
  });

  const updateAll = async ({
    quiet = false,
    onMachineFinished,
  }: {
    readonly quiet?: boolean;
    readonly onMachineFinished?: (
      environmentId: EnvironmentId,
      runs: readonly ProviderUpdateRun[],
    ) => void;
  } = {}) => {
    const runs = await updateProvidersOn(machines, updateProvider, onMachineFinished);
    const view = quiet ? null : getProviderUpdateRunToastView(runs, m);
    if (view) {
      toastManager.add(
        stackedThreadToast({
          ...view,
          description: <span className="whitespace-pre-line">{view.description}</span>,
          data: { copyText: view.description },
        }),
      );
    }
    return runs;
  };

  return { machines, updateAll };
}

/** Names the machines whose provider versions could not be checked, or null. */
export function useUncheckedProvidersNote() {
  const m = useMessages();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const uncheckedByEnvironment = useUncheckedProviders();
  return uncheckedProvidersNote(
    environments.flatMap(({ environmentId, label, connection }) =>
      connection.phase === "connected" && manageableIds.has(environmentId)
        ? [{ label, names: uncheckedByEnvironment.get(environmentId) ?? "" }]
        : [],
    ),
    m,
  );
}

export function UncheckedProvidersNote() {
  const note = useUncheckedProvidersNote();
  return note === null ? null : <span className="wrap-anywhere">{note}</span>;
}

export function ProviderUpdatesAction({
  environmentIds,
  allEnvironments = false,
}: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly allEnvironments?: boolean;
}) {
  const t = useUiTranslation();
  const { machines, updateAll } = useProviderUpdates(environmentIds);
  const pending = useRef(false);
  const [isPending, setIsPending] = useState(false);
  if (machines.length === 0 && !isPending) {
    return null;
  }

  const handleUpdate = async () => {
    if (pending.current) return;
    pending.current = true;
    setIsPending(true);
    await settlePromise(() => updateAll());
    pending.current = false;
    setIsPending(false);
  };

  return (
    <SharedTooltipTrigger
      render={
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={isPending}
          onClick={() => void handleUpdate()}
        >
          {isPending
            ? t("Updating…")
            : t(allEnvironments ? "Update all environments" : "Update providers")}
        </Button>
      }
      label={machines.map((machine) => (
        <div key={machine.environmentId}>
          {machine.label}:{" "}
          {machine.candidates
            .map((candidate) => PROVIDER_DISPLAY_NAMES[candidate.driver] ?? candidate.driver)
            .join(", ")}
        </div>
      ))}
      side="top"
    />
  );
}

export function ProviderEnvironmentActions({
  environmentIds,
}: {
  readonly environmentIds: readonly EnvironmentId[];
}) {
  const t = useUiTranslation();
  const { environments } = useEnvironments();
  const manageableIds = useEnvironmentsWithScope(environments, AuthProvidersManageScope);
  const canCheck = environments.some(
    (environment) =>
      environmentIds.includes(environment.environmentId) &&
      environment.connection.phase === "connected" &&
      manageableIds.has(environment.environmentId),
  );
  const check = useCheckProviderUpdates(environmentIds);
  const pending = useRef(false);
  const [isPending, setIsPending] = useState(false);
  const handleCheck = async () => {
    if (pending.current) return;
    pending.current = true;
    setIsPending(true);
    await settlePromise(() => check({ reloadSecrets: true }));
    pending.current = false;
    setIsPending(false);
  };
  return (
    <div className="-me-2 flex min-w-0 flex-col items-end gap-1 @min-[40rem]/providers:flex-row @min-[40rem]/providers:items-center @min-[40rem]/providers:gap-2">
      <ProviderUpdatesAction environmentIds={environmentIds} allEnvironments />
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={isPending || !canCheck}
        aria-busy={isPending}
        onClick={() => void handleCheck()}
      >
        <RefreshIcon refreshing={isPending} />
        {t(isPending ? "Refreshing providers" : "Check all environments")}
      </Button>
    </div>
  );
}
