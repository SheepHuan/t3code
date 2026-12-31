import type {
  SourceControlProviderAuth,
  SourceControlProviderDiscoveryItem,
} from "@t3tools/contracts";
import type { HostCredentialSettings } from "@t3tools/source-control-core/shared/definition";
import * as Option from "effect/Option";

import {
  configuredSourceControlTokenHosts,
  type SourceControlHostCredentials,
} from "./sourceControlClients.ts";

export type DiscoveredAccount = NonNullable<SourceControlProviderAuth["accounts"]>[number];

export interface HostAccountGroup {
  readonly host: string;
  readonly activeAccount: string | null;
  readonly selectable: ReadonlyArray<string>;
  readonly broken: ReadonlyArray<DiscoveredAccount>;
  readonly environmentVariable: string | null;
}

export function groupHostAccounts(
  accounts: ReadonlyArray<DiscoveredAccount>,
  additionalHosts: ReadonlyArray<string> = [],
): ReadonlyArray<HostAccountGroup> {
  const hosts = [...new Set([...accounts.map((entry) => entry.host), ...additionalHosts])];
  return hosts.map((host) => {
    const entries = accounts.filter((entry) => entry.host === host);
    const stored = entries.filter((entry) => entry.environmentVariable === undefined);
    const selectable = stored.filter((entry) => entry.authenticated);
    return {
      host,
      activeAccount: (selectable.find((entry) => entry.active) ?? selectable[0])?.account ?? null,
      selectable: [...new Set(selectable.map((entry) => entry.account))],
      broken: stored.filter((entry) => !entry.authenticated),
      environmentVariable:
        entries.find((entry) => entry.environmentVariable)?.environmentVariable ?? null,
    };
  });
}

export function nextHostAccountChoices(
  current: HostCredentialSettings["hosts"],
  host: string,
  change: { readonly enabled?: boolean; readonly account?: string | null },
): HostCredentialSettings["hosts"] {
  const { account: previous, enabled: wasEnabled, ...rules } = current[host] ?? {};
  const enabled = change.enabled ?? wasEnabled ?? true;
  const account = change.account === undefined ? previous : (change.account ?? undefined);
  const { [host]: _replaced, ...rest } = current;
  if (enabled && account === undefined && Object.keys(rules).length === 0) return rest;
  return { ...rest, [host]: { ...rules, enabled, ...(account === undefined ? {} : { account }) } };
}

export function hostAccountRows(
  item: SourceControlProviderDiscoveryItem,
  credentials: SourceControlHostCredentials,
  { hosts, tokens, signIns }: HostCredentialSettings,
) {
  const { auth } = item;
  const accounts = auth.accounts ?? [];
  const primary = Option.getOrNull(auth.host);
  const saved = configuredSourceControlTokenHosts(item.kind, tokens);
  const app = item.appSignIn ? credentials.appSignIn : undefined;
  const signedIn = app?.hosts.filter((host) => signIns[host]) ?? [];
  const groups = groupHostAccounts(accounts, [
    ...Object.keys(hosts),
    ...saved,
    ...signedIn,
    ...(primary ? [primary] : []),
  ]);
  return groups.map((group) => {
    const { host, selectable } = group;
    const choice = hosts[host];
    const enabled = choice?.enabled !== false;
    const pin = choice?.account ?? null;
    const stale = pin !== null && !selectable.includes(pin);
    const reported = host === primary;
    const verified =
      reported && auth.status === "authenticated" ? Option.getOrNull(auth.account) : null;
    // The API probe can see an environment login even when gh doesn't list it. Never show raw probe text.
    const variable =
      group.environmentVariable ??
      (reported
        ? Option.getOrNull(auth.detail)?.match(/\b(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN\b/u)?.[0]
        : undefined);
    const source = saved.includes(host)
      ? "saved"
      : signedIn.includes(host)
        ? "app"
        : variable
          ? "environment"
          : "cli";
    const login =
      source === "cli"
        ? (stale ? null : pin) ?? group.activeAccount ?? verified
        : source === "environment" && !reported
          ? accounts.find(
              (entry) => entry.host === host && entry.environmentVariable && entry.authenticated,
            )?.account
          : verified;
    return {
      group,
      enabled,
      pin,
      stale,
      source,
      variable,
      login: enabled ? login : null,
      unknown: reported
        ? auth.status === "unknown"
        : source === "saved" || source === "app" || auth.accounts === undefined,
      hasOverrides:
        Object.keys(choice?.owners ?? {}).length > 0 ||
        Object.keys(choice?.repositories ?? {}).length > 0,
    };
  });
}
