import { rankComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import type {
  EnvironmentId,
  PeerModelCatalogEntry,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";

import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

type ComposerModelItem = Extract<ComposerCommandItem, { type: "model" }>;

interface MentionCandidate {
  readonly environmentId?: EnvironmentId;
  readonly environmentLabel?: string;
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly providerDisplayName: string;
  readonly acpRegistryAgentId: string | undefined;
  readonly acpRegistryIconUrl: string | undefined;
  readonly option: ModelEsque;
}

export function matchComposerModelItems(input: {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly peerCatalogs?: ReadonlyArray<PeerModelCatalogEntry>;
  readonly query: string;
}): ComposerModelItem[] {
  const candidates: Array<MentionCandidate> = [];
  for (const entry of input.instanceEntries) {
    if (!isProviderInstancePickerReady(entry)) continue;
    for (const option of input.modelOptionsByInstance.get(entry.instanceId) ?? []) {
      // The picker hides legacy models by default; skip them so they don't fill the result cap.
      if (option.isLegacy || option.isUnavailable) continue;
      candidates.push({
        instanceId: entry.instanceId,
        driverKind: entry.driverKind,
        providerDisplayName: entry.displayName,
        acpRegistryAgentId: entry.acpRegistryAgentId,
        acpRegistryIconUrl: entry.acpRegistryIconUrl,
        option,
      });
    }
  }

  for (const peer of input.peerCatalogs ?? []) {
    if (peer.status !== "reachable" || peer.access === "read-only") continue;
    for (const provider of peer.providers) {
      if (!provider.canRunChildTask || provider.quotaStatus === "exhausted") continue;
      const providerDisplayName = provider.displayName?.trim() || provider.providerInstanceId;
      for (const model of provider.models) {
        if (model.quotaStatus === "exhausted") continue;
        candidates.push({
          environmentId: peer.environmentId,
          environmentLabel: peer.label,
          instanceId: provider.providerInstanceId,
          driverKind: provider.driverKind,
          providerDisplayName,
          acpRegistryAgentId: undefined,
          acpRegistryIconUrl: undefined,
          option: {
            slug: model.slug,
            name: model.name,
            ...(model.shortName ? { shortName: model.shortName } : {}),
            ...(model.subProvider ? { subProvider: model.subProvider } : {}),
          },
        });
      }
    }
  }

  return rankComposerModelMentions(candidates, input.query, (candidate) => ({
    name: candidate.option.name,
    slug: candidate.option.slug,
    ...(candidate.option.shortName ? { shortName: candidate.option.shortName } : {}),
    ...(candidate.option.subProvider ? { subProvider: candidate.option.subProvider } : {}),
    driverKind: candidate.driverKind,
    providerDisplayName: candidate.providerDisplayName,
    ...(candidate.environmentLabel ? { environmentLabel: candidate.environmentLabel } : {}),
  })).map(({ candidate, searchText }) => ({
    id:
      candidate.environmentId === undefined
        ? `local-model:${encodeURIComponent(candidate.instanceId)}:${encodeURIComponent(candidate.option.slug)}`
        : `remote-model:${encodeURIComponent(candidate.environmentId)}:${encodeURIComponent(candidate.instanceId)}:${encodeURIComponent(candidate.option.slug)}`,
    type: "model",
    ...(candidate.environmentId === undefined ? {} : { environmentId: candidate.environmentId }),
    ...(candidate.environmentLabel === undefined
      ? {}
      : { environmentLabel: candidate.environmentLabel }),
    instanceId: candidate.instanceId,
    model: candidate.option.slug,
    driverKind: candidate.driverKind,
    providerDisplayName: candidate.providerDisplayName,
    acpRegistryAgentId: candidate.acpRegistryAgentId,
    acpRegistryIconUrl: candidate.acpRegistryIconUrl,
    label: getDisplayModelName(candidate.option),
    description: candidate.option.subProvider ?? candidate.providerDisplayName,
    modelSearchText: searchText,
  }));
}
