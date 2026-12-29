import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  type EnvironmentId,
  peerProviderPolicyKey,
  type ProviderUnavailableFallbackPolicy,
  type ServerSettings,
} from "@t3tools/contracts";
import { virtualModelName } from "@t3tools/shared/virtualModels";
import { useGT } from "gt-react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import {
  offersLinkedEnvironmentsAtom,
  useLinkedEnvironments,
  usePeerModelCatalog,
} from "../../state/peerLinks";
import { useEnvironmentScope } from "../../state/session";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

const POLICY_ERROR_VALUE = "error";
const POLICY_VM_PREFIX = "vm:";

export function UnavailableFallbackPolicyControl(props: {
  readonly id?: string;
  readonly ariaLabel: string;
  readonly policy: ProviderUnavailableFallbackPolicy | undefined;
  readonly virtualModels: ServerSettings["virtualModels"];
  readonly disabled: boolean;
  readonly onChange: (next: ProviderUnavailableFallbackPolicy) => void;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const virtualModelEntries = Object.entries(props.virtualModels ?? {}).map(([id, config]) => ({
    id,
    label: config.name?.trim() || virtualModelName(id, t),
  }));
  const currentValue =
    props.policy?.mode === "virtual-model-fallback"
      ? `${POLICY_VM_PREFIX}${props.policy.virtualModelId}`
      : POLICY_ERROR_VALUE;
  const activeVmId =
    props.policy?.mode === "virtual-model-fallback" ? props.policy.virtualModelId : null;
  const activeVm =
    activeVmId !== null ? virtualModelEntries.find((entry) => entry.id === activeVmId) : undefined;
  const missingSavedVm = activeVmId !== null && activeVm === undefined;

  const displayLabel =
    activeVmId === null
      ? gt`Explicit error (default)`
      : activeVm !== undefined
        ? gt`Fall back to ${{ name: activeVm.label }}`
        : gt`Fall back to ${{ name: activeVmId }} (missing)`;

  return (
    <div className="w-full sm:w-64">
      <Select
        value={currentValue}
        disabled={props.disabled}
        onValueChange={(value) => {
          if (value === null) return;
          if (value === POLICY_ERROR_VALUE) {
            props.onChange({ mode: "error" });
            return;
          }
          if (value.startsWith(POLICY_VM_PREFIX)) {
            const virtualModelId = value.slice(POLICY_VM_PREFIX.length);
            if (virtualModelId.length > 0) {
              props.onChange({ mode: "virtual-model-fallback", virtualModelId });
            }
          }
        }}
      >
        <SelectTrigger
          id={props.id}
          size="sm"
          className="w-full min-w-0"
          aria-label={props.ariaLabel}
        >
          <SelectValue>{displayLabel}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          <SelectItem value={POLICY_ERROR_VALUE}>{gt`Explicit error (default)`}</SelectItem>
          {missingSavedVm ? (
            <SelectItem value={`${POLICY_VM_PREFIX}${activeVmId}`}>
              {gt`Fall back to ${{ name: activeVmId }} (missing)`}
            </SelectItem>
          ) : null}
          {virtualModelEntries.map((entry) => (
            <SelectItem key={entry.id} value={`${POLICY_VM_PREFIX}${entry.id}`}>
              {gt`Fall back to ${{ name: entry.label }}`}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

export function CrossEnvironmentModelSettings(props: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const offersLinks = useAtomValue(offersLinkedEnvironmentsAtom(props.environmentId));
  const linkedEnvironments = useLinkedEnvironments(props.environmentId);
  const canManageProviders = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  const settings = useEnvironmentSettings(props.environmentId);
  const updateSettings = useUpdateEnvironmentSettings(props.environmentId);
  const [saving, setSaving] = useState(false);

  const hasLinks = offersLinks && linkedEnvironments.size > 0;
  const peerCatalog = usePeerModelCatalog(props.environmentId, hasLinks);

  if (!hasLinks) return null;

  const controlsDisabled = props.readOnly || !canManageProviders || saving;
  const knownLinkedIds = new Set<EnvironmentId>([
    ...linkedEnvironments.keys(),
    ...peerCatalog.environments.map((entry) => entry.environmentId),
  ]);
  const labelFor = (id: EnvironmentId) =>
    peerCatalog.environments.find((entry) => entry.environmentId === id)?.label ??
    linkedEnvironments.get(id) ??
    id;

  const savedPriority = settings.peerModelRoutingPriority.filter((id) => knownLinkedIds.has(id));
  const unprioritized = [...knownLinkedIds]
    .filter((id) => !savedPriority.includes(id))
    .toSorted((left, right) => labelFor(left).localeCompare(labelFor(right)));
  const orderedPeerIds = [...savedPriority, ...unprioritized];

  const movePeer = async (index: number, delta: -1 | 1) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= orderedPeerIds.length || controlsDisabled) return;
    const nextOrder = [...orderedPeerIds];
    const [moved] = nextOrder.splice(index, 1);
    if (moved === undefined) return;
    nextOrder.splice(nextIndex, 0, moved);
    setSaving(true);
    await updateSettings({ peerModelRoutingPriority: nextOrder });
    setSaving(false);
  };

  const resetPriority = async () => {
    if (controlsDisabled) return;
    setSaving(true);
    await updateSettings({ peerModelRoutingPriority: [] });
    setSaving(false);
  };

  const updatePeerProviderPolicy = async (
    peerEnvironmentId: EnvironmentId,
    providerInstanceId: Parameters<typeof peerProviderPolicyKey>[1],
    policy: ProviderUnavailableFallbackPolicy,
  ) => {
    if (controlsDisabled) return;
    const key = peerProviderPolicyKey(peerEnvironmentId, providerInstanceId);
    setSaving(true);
    await updateSettings({
      peerProviderPolicies: {
        [key]: policy.mode === "error" ? null : policy,
      },
    });
    setSaving(false);
  };

  const statusBadge = (status: (typeof peerCatalog.environments)[number]["status"]) => {
    if (status === "reachable") {
      return <Badge variant="outline">{gt`Reachable`}</Badge>;
    }
    if (status === "expired") {
      return <Badge variant="destructive">{gt`Session expired`}</Badge>;
    }
    return <Badge variant="secondary">{gt`Offline`}</Badge>;
  };

  return (
    <SettingsSection
      id="cross-environment-models"
      title={gt`Cross-environment models`}
      headerAction={
        <SharedTooltipTrigger
          label={gt`Refresh linked machine models`}
          render={
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Refresh linked machine models`}
              disabled={peerCatalog.isPending}
              onClick={() => peerCatalog.refresh()}
            />
          }
        >
          <RefreshIcon className="size-4" />
        </SharedTooltipTrigger>
      }
    >
      {orderedPeerIds.length >= 2 ? (
        <div className="px-3 py-3.5 sm:px-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-sm font-medium text-foreground">{gt`Peer routing priority`}</p>
              <p className="text-xs text-muted-foreground">
                {gt`Local models always run first. When multiple linked machines share a remote model, matching repositories win first, then this priority order.`}
              </p>
            </div>
            {settings.peerModelRoutingPriority.length > 0 ? (
              <SettingResetButton
                ariaLabel={gt`Reset peer routing priority`}
                onClick={() => void resetPriority()}
              />
            ) : null}
          </div>
          <ol className="mt-3 divide-y divide-border rounded-lg border border-border">
            {orderedPeerIds.map((peerId, index) => (
              <li key={peerId} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="w-5 text-xs tabular-nums text-muted-foreground">
                    {index + 1}.
                  </span>
                  <span data-privacy="project" className="truncate text-sm font-medium">
                    {labelFor(peerId)}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Move ${{ machine: labelFor(peerId) }} up`}
                    disabled={controlsDisabled || index === 0}
                    onClick={() => void movePeer(index, -1)}
                  >
                    <ArrowUpIcon aria-hidden className="size-3.5" />
                  </Button>
                  <Button
                    size="icon-xs"
                    variant="ghost-muted"
                    aria-label={gt`Move ${{ machine: labelFor(peerId) }} down`}
                    disabled={controlsDisabled || index === orderedPeerIds.length - 1}
                    onClick={() => void movePeer(index, 1)}
                  >
                    <ArrowDownIcon aria-hidden className="size-3.5" />
                  </Button>
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {peerCatalog.environments.length === 0 ? (
        <p className="px-3 py-4 text-sm text-muted-foreground sm:px-4">
          {peerCatalog.isPending
            ? gt`Loading linked machine catalogs…`
            : gt`No linked machine model catalogs available yet.`}
        </p>
      ) : (
        peerCatalog.environments.map((peer) => (
          <div key={peer.environmentId} className="divide-y divide-border">
            <div className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-3 py-2.5 sm:px-4">
              <div className="flex min-w-0 items-center gap-2">
                <span data-privacy="project" className="truncate text-xs font-medium">
                  {peer.label}
                </span>
                {statusBadge(peer.status)}
                {peer.access === "read-only" ? (
                  <Badge variant="secondary">{gt`Read-only`}</Badge>
                ) : null}
              </div>
              {peer.partial ? (
                <span className="text-xs text-muted-foreground">{gt`Partial catalog`}</span>
              ) : null}
            </div>
            {peer.providers.length === 0 ? (
              <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
                {gt`No providers discovered on this machine yet.`}
              </p>
            ) : (
              peer.providers.map((provider) => {
                const policyKey = peerProviderPolicyKey(
                  peer.environmentId,
                  provider.providerInstanceId,
                );
                const savedPolicy = settings.peerProviderPolicies[policyKey];
                const providerTitle = provider.displayName?.trim() || provider.providerInstanceId;
                return (
                  <SettingsRow
                    key={policyKey}
                    title={
                      <span className="inline-flex items-center gap-2">
                        <ProviderInstanceIcon
                          driverKind={provider.driverKind}
                          displayName={providerTitle}
                          className="size-4 shrink-0"
                          iconClassName="size-4"
                        />
                        <span>{providerTitle}</span>
                      </span>
                    }
                    description={
                      provider.canRunChildTask
                        ? gt`Fallback policy when ${{ provider: providerTitle }} on ${{ machine: peer.label }} is offline, expired, or out of quota.`
                        : gt`Currently unavailable on ${{ machine: peer.label }}. Choose whether delegated tasks fail loudly or fall back to a local virtual model.`
                    }
                    control={
                      <UnavailableFallbackPolicyControl
                        ariaLabel={gt`Unavailable policy for ${{ provider: providerTitle }} on ${{ machine: peer.label }}`}
                        policy={savedPolicy}
                        virtualModels={settings.virtualModels}
                        disabled={controlsDisabled}
                        onChange={(next) =>
                          void updatePeerProviderPolicy(
                            peer.environmentId,
                            provider.providerInstanceId,
                            next,
                          )
                        }
                      />
                    }
                  />
                );
              })
            )}
          </div>
        ))
      )}
    </SettingsSection>
  );
}
