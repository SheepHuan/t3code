import { useUiTranslation } from "~/hooks/useUiTranslation";
import { useAtomValue } from "@effect/atom-react";
import { modelMentionSlugCandidates } from "@t3tools/client-runtime/composer-model-mentions";
import type { EnvironmentId, PeerModelCatalogEntry, ProviderDriverKind } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { brandProviderInstanceEntries, deriveProviderInstanceEntries } from "~/providerInstances";
import { usePeerModelCatalog } from "~/state/peerLinks";
import { serverEnvironment } from "~/state/server";
import { contextChipAccentWithHueOf } from "~/themePalette";
import { ContextChipPopover } from "../contextChipParts";
import { ProviderInstanceIcon, providerLogoColor } from "./ProviderInstanceIcon";
import { getDisplayModelName } from "./providerIconUtils";

interface ModelMentionPresentation {
  /** The known model the mention names, which may leave a closing quote or `’s` of it as text. */
  readonly slug: string;
  readonly label: string;
  readonly providerLabel: string;
  readonly environmentLabel?: string;
  readonly driverKind: ProviderDriverKind;
  readonly providerDisplayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
}

function presentationsEqual(left: ModelMentionPresentation, right: ModelMentionPresentation) {
  return (
    left.slug === right.slug &&
    left.label === right.label &&
    left.providerLabel === right.providerLabel &&
    left.environmentLabel === right.environmentLabel &&
    left.driverKind === right.driverKind &&
    left.providerDisplayName === right.providerDisplayName &&
    left.acpRegistryAgentId === right.acpRegistryAgentId &&
    left.acpRegistryIconUrl === right.acpRegistryIconUrl
  );
}

// Keyed per mention so provider status pushes don't rerender every message that names a model.
const modelMentionPresentationAtom = Atom.family((key: string) =>
  Atom.make((get): ModelMentionPresentation | null => {
    const [environmentId, instanceId, model] = key.split("\u0000") as [string, string, string];
    if (!environmentId) return null;
    const config = get(serverEnvironment.configValueAtom(environmentId as EnvironmentId));
    const provider = config?.providers.find((candidate) => candidate.instanceId === instanceId);
    const slugs = modelMentionSlugCandidates(model);
    const option = slugs
      .map((slug) => provider?.models.find((candidate) => candidate.slug === slug))
      .find((candidate) => candidate !== undefined);
    if (!config || !provider || !option) return null;
    const [entry] = brandProviderInstanceEntries(
      deriveProviderInstanceEntries([provider]),
      config.settings,
    );
    if (!entry) return null;
    const next: ModelMentionPresentation = {
      slug: option.slug,
      label: getDisplayModelName(option),
      providerLabel: option.subProvider ?? entry.displayName,
      driverKind: entry.driverKind,
      providerDisplayName: entry.displayName,
      acpRegistryAgentId: entry.acpRegistryAgentId,
      acpRegistryIconUrl: entry.acpRegistryIconUrl,
    };
    const previous = Option.getOrNull(get.self<ModelMentionPresentation | null>());
    return previous && presentationsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("model-mention-presentation")),
);

export function modelMentionKey(
  instanceId: string,
  model: string,
  targetEnvironmentId?: string,
): string {
  return targetEnvironmentId
    ? `${targetEnvironmentId}\u0000${instanceId}\u0000${model}`
    : `${instanceId}\u0000${model}`;
}

const EMPTY_MODEL_MENTION_KEYS: ReadonlySet<string> = new Set();

export function collectPeerCatalogModelMentionKeys(
  peerCatalogs: ReadonlyArray<PeerModelCatalogEntry>,
): ReadonlySet<string> {
  if (peerCatalogs.length === 0) return EMPTY_MODEL_MENTION_KEYS;
  const keys = new Set<string>();
  for (const peer of peerCatalogs) {
    for (const provider of peer.providers) {
      for (const model of provider.models) {
        keys.add(modelMentionKey(provider.providerInstanceId, model.slug, peer.environmentId));
      }
    }
  }
  return keys.size === 0 ? EMPTY_MODEL_MENTION_KEYS : keys;
}

// Keeps its identity until the environment's models change, so status pushes don't reconcile the composer.
export const modelMentionKeysAtom = Atom.family((environmentId: string) =>
  Atom.make((get): ReadonlySet<string> => {
    const config = environmentId
      ? get(serverEnvironment.configValueAtom(environmentId as EnvironmentId))
      : null;
    const next = new Set(
      config?.providers.flatMap((provider) =>
        provider.models.map((option) => modelMentionKey(provider.instanceId, option.slug)),
      ),
    );
    const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
    return previous && previous.size === next.size && [...next].every((key) => previous.has(key))
      ? previous
      : next;
  }).pipe(Atom.withLabel("model-mention-keys")),
);

function logoAccent(driverKind: ProviderDriverKind): string | undefined {
  const color = providerLogoColor(driverKind);
  return (color && contextChipAccentWithHueOf("model", color)) || undefined;
}

function remotePresentationFromCatalog(
  peerCatalogs: ReadonlyArray<PeerModelCatalogEntry>,
  targetEnvironmentId: string,
  instanceId: string,
  model: string,
): ModelMentionPresentation | null {
  const peer = peerCatalogs.find((entry) => entry.environmentId === targetEnvironmentId);
  const provider = peer?.providers.find((entry) => entry.providerInstanceId === instanceId);
  const slugs = modelMentionSlugCandidates(model);
  const option = slugs
    .map((slug) => provider?.models.find((entry) => entry.slug === slug))
    .find((entry) => entry !== undefined);
  if (!peer || !provider || !option) return null;
  const providerDisplayName = provider.displayName?.trim() || provider.providerInstanceId;
  return {
    slug: option.slug,
    label: getDisplayModelName({
      slug: option.slug,
      name: option.name,
      ...(option.shortName ? { shortName: option.shortName } : {}),
      ...(option.subProvider ? { subProvider: option.subProvider } : {}),
    }),
    providerLabel: option.subProvider ?? providerDisplayName,
    environmentLabel: peer.label,
    driverKind: provider.driverKind,
    providerDisplayName,
    acpRegistryAgentId: undefined,
    acpRegistryIconUrl: undefined,
  };
}

export function ModelMentionChip(props: {
  environmentId: EnvironmentId | null;
  targetEnvironmentId?: string | undefined;
  instanceId: string;
  model: string;
  source: string;
}) {
  const t = useUiTranslation();
  const isRemote =
    Boolean(props.targetEnvironmentId) && props.targetEnvironmentId !== props.environmentId;
  const directEnvId = (
    isRemote ? props.targetEnvironmentId : props.environmentId
  ) as EnvironmentId | null;
  const directPresentation = useAtomValue(
    modelMentionPresentationAtom(
      `${directEnvId ?? ""}\u0000${props.instanceId}\u0000${props.model}`,
    ),
  );
  // Only query the host's cached peer catalog when a remote model mention actually renders.
  const peerCatalog = usePeerModelCatalog(props.environmentId, isRemote);
  const remotePresentation =
    isRemote && props.targetEnvironmentId
      ? remotePresentationFromCatalog(
          peerCatalog.environments,
          props.targetEnvironmentId,
          props.instanceId,
          props.model,
        )
      : null;
  const presentation =
    remotePresentation ??
    (directPresentation && isRemote && props.targetEnvironmentId
      ? {
          ...directPresentation,
          environmentLabel:
            peerCatalog.environments.find(
              (entry) => entry.environmentId === props.targetEnvironmentId,
            )?.label ?? props.targetEnvironmentId,
        }
      : directPresentation);

  if (!presentation) return props.source;
  const accent = logoAccent(presentation.driverKind);
  const tail = props.model.slice(presentation.slug.length);
  const source = props.source.slice(0, props.source.length - tail.length);
  const chipLabelText = presentation.environmentLabel
    ? `${presentation.label} · ${presentation.environmentLabel}`
    : presentation.label;
  const chipLabel = presentation.environmentLabel ? (
    <>
      {presentation.label}
      {" · "}
      <span data-privacy="project">{presentation.environmentLabel}</span>
    </>
  ) : (
    presentation.label
  );
  const chip = (
    <ContextChipPopover
      kind="neutral"
      accent={accent}
      icon={
        <ProviderInstanceIcon
          driverKind={presentation.driverKind}
          displayName={presentation.providerDisplayName}
          acpRegistryAgentId={presentation.acpRegistryAgentId}
          acpRegistryIconUrl={presentation.acpRegistryIconUrl}
          className="z-auto"
          iconClassName="size-[1em]"
        />
      }
      label={chipLabel}
      accessibleLabel={t("Model {name}", { name: chipLabelText })}
      triggerLabel={t("Model {name}. Show details", { name: chipLabelText })}
      copyMarkdown={source}
    >
      <div className="space-y-1 p-2 text-sm">
        <p className="font-medium">{presentation.label}</p>
        <p className="text-muted-foreground">
          {presentation.environmentLabel ? (
            <>
              {presentation.providerLabel}
              {" · "}
              <span data-privacy="project">{presentation.environmentLabel}</span>
            </>
          ) : (
            presentation.providerLabel
          )}
        </p>
        <p
          className="font-mono text-xs text-muted-foreground"
          data-privacy={isRemote ? "project" : undefined}
        >
          {source}
        </p>
      </div>
    </ContextChipPopover>
  );
  return tail ? (
    <>
      {chip}
      {tail}
    </>
  ) : (
    chip
  );
}
