import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { workflowReferenceThreadId } from "@t3tools/client-runtime/workflows";
import {
  isMeituanServiceEnabled,
  type EnvironmentId,
  type MeituanReleasePreview,
  type ServerConfig,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { GitBranchIcon, RocketIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";
import { isSensitiveBranchName } from "~/privacy/privacyMode";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { vcsEnvironment } from "~/state/vcs";
import { ReleaseRepairLimit, ReleaseSource } from "./MeituanReleaseFields";
import {
  defaultRepairLimit,
  releaseChoices,
  releaseRepositories,
  type ReleaseChoice,
  type ReleaseDefaults,
} from "./meituanRelease.logic";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { MenuItem, MenuItemLabel, MenuSeparator } from "./ui/menu";
import { Spinner } from "./ui/spinner";

export interface MeituanReleaseTarget {
  readonly threadId: ThreadId;
  readonly cwds: readonly string[];
}

type PreviewState = "loading" | { error: string } | MeituanReleasePreview;

export function useMeituanReleaseAction(
  environmentId: EnvironmentId,
  config: ServerConfig | null,
  target: MeituanReleaseTarget | undefined,
  menuOpen: boolean,
) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const [preview, setPreview] = useState<PreviewState | null>(null);
  const request = useRef(0);
  const inspect = useAtomCommand(serverEnvironment.meituanReleasePreview, { reportFailure: false });
  const settings = config?.settings;
  const enabled =
    target &&
    config?.environment.capabilities.meituanRelease === true &&
    isMeituanServiceEnabled(settings, "sourceControl") &&
    isMeituanServiceEnabled(settings, "requirements");
  const available = useAtomValue(
    Atom.make(
      (get) =>
        !!enabled &&
        get(serverEnvironment.meituanReleaseStart.permissionAtom(environmentId)) &&
        get(serverEnvironment.meituanReleasePreview.permissionAtom(environmentId)) &&
        (preview !== null ||
          (menuOpen &&
            target.cwds.some((cwd) => {
              const status = get(
                vcsEnvironment.status({ environmentId, input: { cwd, includeRemote: false } }),
              );
              return (
                AsyncResult.getOrElse(status, () => null)?.sourceControlProvider?.kind === "meituan"
              );
            }))),
    ),
  );
  const runs = useEnvironmentQuery(
    available && target && menuOpen && settings?.workflowsEnabled
      ? serverEnvironment.workflowRunsAbout({ environmentId, input: { subject: target.threadId } })
      : null,
  );
  if (!available || !target || !settings) return { menuItem: null, dialog: null };
  const { threadId } = target;
  const activeRunId = runs.data?.runs.find(
    (run) =>
      run.workflow === "meituan-release" &&
      run.endedAt === null &&
      run.subject &&
      workflowReferenceThreadId(run.subject) === threadId,
  )?.runId;

  function close() {
    request.current++;
    setPreview(null);
  }
  function showRun(runId: string) {
    close();
    void navigate({ to: "/workflows", search: { env: environmentId, run: runId } });
  }
  async function open() {
    const id = ++request.current;
    setPreview("loading");
    const result = await inspect({ environmentId, input: { threadId } });
    if (id !== request.current) return;
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return close();
      setPreview({
        error:
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
          gt`Could not check the repositories.`,
      });
    } else {
      setPreview(result.value);
    }
  }
  const goToLabs = () =>
    void navigate({
      to: "/settings/labs",
      search: { machine: environmentId },
      hash: "workflows-beta",
    });
  return {
    menuItem: (
      <>
        <MenuSeparator />
        <MenuItem
          onClick={() => {
            if (!settings.workflowsEnabled) goToLabs();
            else if (activeRunId) showRun(activeRunId);
            else void open();
          }}
        >
          <RocketIcon aria-hidden />
          <MenuItemLabel>
            {!settings.workflowsEnabled
              ? gt`Enable Workflows to prepare a release`
              : activeRunId
                ? gt`View release progress`
                : gt`Prepare release`}
          </MenuItemLabel>
        </MenuItem>
      </>
    ),
    dialog:
      preview !== null && settings.workflowsEnabled ? (
        <ReleaseDialog
          environmentId={environmentId}
          threadId={threadId}
          preview={preview}
          defaults={settings.meituanReleaseDefaults}
          onClose={close}
          onRetry={open}
          showRun={showRun}
        />
      ) : null,
  };
}

function ReleaseDialog({
  environmentId,
  threadId,
  preview,
  defaults,
  onClose,
  onRetry,
  showRun,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  preview: PreviewState;
  defaults: ReleaseDefaults;
  onClose: () => void;
  onRetry: () => void;
  showRun: (id: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const start = useAtomCommand(serverEnvironment.meituanReleaseStart, { reportFailure: false });
  const registry = useContext(RegistryContext);
  const canSave = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const [selection, setSelection] = useState<readonly ReleaseChoice[] | null>(null);
  const [limit, setLimit] = useState<number | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = preview !== "loading" && "repositories" in preview ? preview : null;
  const choices = selection ?? (data ? releaseChoices(data, defaults) : []);
  const repairLimit = limit ?? defaultRepairLimit(choices, defaults);
  const repositories = releaseRepositories(choices);
  const runId = data?.activeRunId;
  const canChoose = data !== null && !runId && choices.length > 0;
  async function submit() {
    if (starting || !canChoose || !repositories) return;
    setStarting(true);
    setError(null);
    const result = await start({ environmentId, input: { threadId, repairLimit, repositories } });
    if (result._tag === "Failure") {
      setStarting(false);
      if (!isAtomCommandInterrupted(result)) {
        setError(
          thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
            gt`Could not start the release workflow.`,
        );
      }
      return;
    }
    if (canSave) {
      const current = registry.get(serverEnvironment.configValueAtom(environmentId));
      const meituanReleaseDefaults = { ...(current?.settings.meituanReleaseDefaults ?? defaults) };
      for (const { repository, source, releases } of repositories) {
        meituanReleaseDefaults[repository] = { source, releases, repairLimit };
      }
      void save({ environmentId, input: { patch: { meituanReleaseDefaults } } });
    }
    registry.refresh(
      serverEnvironment.workflowRunsAbout({ environmentId, input: { subject: threadId } }),
    );
    showRun(result.value.runId);
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !starting) onClose();
      }}
    >
      <DialogPopup showCloseButton={!starting}>
        <DialogHeader>
          <DialogTitle>{gt`Prepare release`}</DialogTitle>
          {canChoose && (
            <DialogDescription>
              {gt`T3 commits and pushes the selected changes, then opens PRs under one existing or new MEP issue. Once reviewers merge all PRs, T3 builds prod packages without deploying them.`}
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogPanel>
          {preview === "loading" ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" />
              {gt`Checking repositories and release items…`}
            </div>
          ) : "error" in preview ? (
            <p role="alert" data-privacy="message" className="text-sm break-words text-destructive">
              {preview.error}
            </p>
          ) : runId ? (
            <p
              role="status"
              className="text-sm"
            >{gt`A release workflow is already running for this thread.`}</p>
          ) : choices.length === 0 ? (
            <p role="status" className="text-sm text-muted-foreground">
              {gt`No Meituan repositories have changes to merge. No workflow will start.`}
            </p>
          ) : (
            <div className="space-y-4" inert={starting}>
              {choices.map((choice, index) => (
                <RepositoryChoice
                  key={choice.repo.repository}
                  choice={choice}
                  showAlias={choices.length > 1}
                  onChange={(next) =>
                    setSelection(choices.map((item, i) => (i === index ? next : item)))
                  }
                />
              ))}
              <ReleaseRepairLimit value={repairLimit} onChange={setLimit} />
              {error && (
                <p
                  role="alert"
                  data-privacy="message"
                  className="text-sm break-words text-destructive"
                >
                  {error}
                </p>
              )}
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={starting} onClick={onClose}>
            {canChoose || preview === "loading" ? gt`Cancel` : gt`Close`}
          </Button>
          {preview !== "loading" && "error" in preview ? (
            <Button onClick={onRetry}>{gt`Try again`}</Button>
          ) : runId ? (
            <Button onClick={() => showRun(runId)}>{gt`View release progress`}</Button>
          ) : canChoose ? (
            <Button disabled={!repositories || starting} onClick={() => void submit()}>
              {starting && <Spinner />}
              {gt`Start workflow`}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RepositoryChoice({
  choice,
  showAlias,
  onChange,
}: {
  choice: ReleaseChoice;
  showAlias: boolean;
  onChange: (choice: ReleaseChoice) => void;
}) {
  const gt = useGT();
  const { repo, checked, releases } = choice;
  const [query, setQuery] = useState("");
  const matches = repo.releases.filter((release) =>
    release.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <section className="space-y-2.5 rounded-xl border p-3" aria-label={repo.repository}>
      <label className="flex cursor-pointer items-start gap-2 text-sm">
        <Checkbox
          checked={checked}
          onCheckedChange={(value) => onChange({ ...choice, checked: value })}
          aria-label={repo.repository}
        />
        <span className="min-w-0 space-y-1">
          <span className="block font-medium wrap-anywhere" data-privacy="project">
            {repo.repository}
            {showAlias &&
              repo.alias &&
              repo.alias !== repo.repository.split("/").at(-1) &&
              repo.alias !== repo.repository && (
                <span className="ms-2 text-xs font-normal text-muted-foreground">{repo.alias}</span>
              )}
          </span>
          <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
            <GitBranchIcon aria-hidden className="size-3.5" />
            <span
              className="wrap-anywhere"
              data-privacy={isSensitiveBranchName(repo.branch) ? "title" : undefined}
            >
              {repo.branch}
            </span>
            {repo.dirty && (
              <span className="text-warning-foreground">{gt`Uncommitted changes`}</span>
            )}
          </span>
        </span>
      </label>
      {checked &&
        (!repo.branch || !repo.headSha ? (
          <p className="text-xs text-destructive">{gt`Check out a branch with a commit first.`}</p>
        ) : !repo.releases.length ? (
          <p className="text-xs text-destructive">{gt`No release items found. Deselect this repository to continue with the others.`}</p>
        ) : (
          <>
            <fieldset className="min-w-0 space-y-1">
              <legend className="text-xs text-muted-foreground">
                {releases.length ? gt`Release items` : gt`Select at least one release item`}
                {repo.releases.length > 1 && (
                  <span className="ms-2 tabular-nums">
                    {releases.length}/{repo.releases.length}
                  </span>
                )}
              </legend>
              {repo.releases.length > 8 && (
                <Input
                  type="search"
                  size="sm"
                  aria-label={gt`Filter release items`}
                  placeholder={gt`Filter release items`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              )}
              <div className="max-h-36 overflow-y-auto">
                {!matches.length && (
                  <p className="py-2 text-xs text-muted-foreground">{gt`No matching release items`}</p>
                )}
                {matches.map((release) => (
                  <label
                    key={release}
                    className="flex cursor-pointer items-center gap-2 rounded-md p-1 text-sm hover:bg-accent/50"
                  >
                    <Checkbox
                      checked={releases.includes(release)}
                      onCheckedChange={(selected) =>
                        onChange({
                          ...choice,
                          releases: selected
                            ? [...releases, release]
                            : releases.filter((item) => item !== release),
                        })
                      }
                    />
                    <span className="wrap-anywhere" data-privacy="project">
                      {release}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <ReleaseSource
              value={choice.source}
              onChange={(source) => onChange({ ...choice, source })}
            />
          </>
        ))}
    </section>
  );
}
