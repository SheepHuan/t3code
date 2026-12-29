import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  peerProviderPolicyKey,
  type ProviderInstanceId,
  type ProviderUnavailableFallbackPolicy,
} from "@t3tools/contracts";
import { virtualModelName } from "@t3tools/shared/virtualModels";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { Menu } from "../../components/ui/Menu";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { useLinkedEnvironments, usePeerModelCatalog } from "../../state/peerLinks";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";

const POLICY_ERROR_EVENT = "error";
const POLICY_VM_PREFIX = "vm:";

export function CrossEnvironmentProviderPoliciesSection({
  environment,
  canManage,
}: {
  readonly environment: SettingsTarget;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const m = useMessages();
  const { environmentId, serverConfig } = environment;
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId)) ?? serverConfig.settings;
  const allowed =
    useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId)) && canManage;
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const peerCatalog = usePeerModelCatalog(environmentId, linkedEnvironments.size > 0);
  const [saving, setSaving] = useState(false);

  if (linkedEnvironments.size === 0) return null;

  const virtualModels = Object.entries(settings.virtualModels ?? {}).map(([id, entry]) => ({
    id,
    label: entry.name?.trim() || virtualModelName(id, t),
  }));

  const labelFor = (id: EnvironmentId) =>
    peerCatalog.environments.find((entry) => entry.environmentId === id)?.label ??
    linkedEnvironments.get(id) ??
    id;

  const knownIds = new Set<EnvironmentId>([
    ...linkedEnvironments.keys(),
    ...peerCatalog.environments.map((entry) => entry.environmentId),
  ]);
  const savedPriority = settings.peerModelRoutingPriority.filter((id) => knownIds.has(id));
  const orderedPeerIds = [
    ...savedPriority,
    ...[...knownIds]
      .filter((id) => !savedPriority.includes(id))
      .sort((left, right) => labelFor(left).localeCompare(labelFor(right))),
  ];

  const policyLabel = (policy: ProviderUnavailableFallbackPolicy | undefined) => {
    if (policy?.mode !== "virtual-model-fallback") return gt`Explicit error (default)`;
    const vm = virtualModels.find((entry) => entry.id === policy.virtualModelId);
    return vm
      ? gt`Fall back to ${{ name: vm.label }}`
      : gt`Fall back to ${{ name: policy.virtualModelId }} (missing)`;
  };

  const applyPolicy = async (
    peerEnvId: EnvironmentId,
    providerInstanceId: ProviderInstanceId,
    eventId: string,
  ) => {
    if (!allowed || saving) return;
    const key = peerProviderPolicyKey(peerEnvId, providerInstanceId);
    const nextValue =
      eventId === POLICY_ERROR_EVENT
        ? null
        : eventId.startsWith(POLICY_VM_PREFIX)
          ? {
              mode: "virtual-model-fallback" as const,
              virtualModelId: eventId.slice(POLICY_VM_PREFIX.length),
            }
          : null;
    setSaving(true);
    const result = await update({
      environmentId,
      input: { patch: { peerProviderPolicies: { [key]: nextValue } } },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not update fallback policy`,
        formatEnvironmentQueryError(result.cause, m),
      );
    }
  };

  const promotePeer = async (peerId: EnvironmentId) => {
    if (!allowed || saving) return;
    const nextOrder = [peerId, ...orderedPeerIds.filter((id) => id !== peerId)];
    setSaving(true);
    const result = await update({
      environmentId,
      input: { patch: { peerModelRoutingPriority: nextOrder } },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not update routing priority`,
        formatEnvironmentQueryError(result.cause, m),
      );
    }
  };

  const resetPriority = async () => {
    if (!allowed || saving) return;
    setSaving(true);
    const result = await update({
      environmentId,
      input: { patch: { peerModelRoutingPriority: [] } },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not update routing priority`,
        formatEnvironmentQueryError(result.cause, m),
      );
    }
  };

  return (
    <SettingsSection title={gt`Cross-environment models`}>
      {orderedPeerIds.length >= 2 ? (
        <View className="border-b border-border px-4 py-3">
          <Text className="text-sm font-t3-medium text-foreground">{gt`Peer routing priority`}</Text>
          <Text className="mt-0.5 text-xs text-foreground-muted">
            {gt`Local models always run first. Tap a linked machine to move it to the top when multiple peers share a model.`}
          </Text>
          <View className="mt-2">
            {orderedPeerIds.map((peerId, index) =>
              allowed && !saving && index > 0 ? (
                <ListRow
                  key={peerId}
                  label={`${index + 1}. ${labelFor(peerId)}`}
                  description={gt`Tap to prioritize`}
                  onPress={() => void promotePeer(peerId)}
                />
              ) : (
                <View key={peerId} className="gap-0.5 py-2">
                  <Text className="text-sm text-foreground">
                    {`${index + 1}. ${labelFor(peerId)}`}
                  </Text>
                  <Text className="text-xs text-foreground-muted">
                    {index === 0 ? gt`Highest peer priority` : gt`Tap to prioritize`}
                  </Text>
                </View>
              ),
            )}
            {allowed && !saving && settings.peerModelRoutingPriority.length > 0 ? (
              <ListRow
                label={gt`Reset priority`}
                description={gt`Use automatic quota and repository ranking`}
                onPress={() => void resetPriority()}
              />
            ) : null}
          </View>
        </View>
      ) : null}

      {peerCatalog.environments.length === 0 ? (
        <View className="px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            {peerCatalog.isPending
              ? gt`Loading linked machine catalogs…`
              : gt`No linked machine providers available yet.`}
          </Text>
        </View>
      ) : (
        peerCatalog.environments.map((peer) =>
          peer.providers.map((provider) => {
            const key = peerProviderPolicyKey(peer.environmentId, provider.providerInstanceId);
            const savedPolicy = settings.peerProviderPolicies[key];
            const providerTitle = provider.displayName?.trim() || provider.providerInstanceId;
            const actions = [
              { id: POLICY_ERROR_EVENT, title: gt`Explicit error (default)` },
              ...virtualModels.map((entry) => ({
                id: `${POLICY_VM_PREFIX}${entry.id}`,
                title: gt`Fall back to ${{ name: entry.label }}`,
              })),
            ];
            return (
              <View key={key} className="flex-row items-center">
                <View className="min-w-0 flex-1">
                  {allowed ? (
                    <Menu
                      accessibilityLabel={gt`Unavailable policy for ${{ provider: providerTitle }} on ${{ machine: peer.label }}`}
                      actions={actions}
                      onPressAction={({ nativeEvent }) => {
                        void applyPolicy(
                          peer.environmentId,
                          provider.providerInstanceId,
                          nativeEvent.event,
                        );
                      }}
                    >
                      <View className="flex-row items-center gap-3 px-4 py-3">
                        <SymbolView name="link" size={18} tintColorClassName="accent-icon" />
                        <View className="min-w-0 flex-1 gap-0.5">
                          <Text className="text-sm text-foreground">
                            {`${providerTitle} · ${peer.label}`}
                          </Text>
                          <Text className="text-xs text-foreground-muted">
                            {policyLabel(savedPolicy)}
                          </Text>
                        </View>
                        <SymbolView
                          name="ellipsis"
                          size={16}
                          tintColorClassName="accent-icon-subtle"
                        />
                      </View>
                    </Menu>
                  ) : (
                    <View className="gap-1 px-4 py-3">
                      <Text className="text-sm text-foreground">
                        {`${providerTitle} · ${peer.label}`}
                      </Text>
                      <Text className="text-xs text-foreground-muted">
                        {policyLabel(savedPolicy)}
                      </Text>
                    </View>
                  )}
                </View>
              </View>
            );
          }),
        )
      )}
    </SettingsSection>
  );
}
