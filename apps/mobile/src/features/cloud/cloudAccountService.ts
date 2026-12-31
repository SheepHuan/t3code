import type { PersonalRelaySession } from "@t3tools/shared/personalRelay";
import {
  personalRelaySession,
  saveNextMobileRelay,
  personalRelayToken,
  signOutPersonalRelay,
} from "./mobileRelay";
import type { getClerkInstance } from "@clerk/expo";
import {
  createCloudAccountService,
  ManagedRelay,
  observeClerkRelayTokenRequests,
  setManagedRelaySession,
  type ClerkTokenFailureInfo,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

type ClerkInstance = ReturnType<typeof getClerkInstance>;

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
  lastClerkTokenFailure?: () => ClerkTokenFailureInfo | null,
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
    ...(lastClerkTokenFailure !== undefined ? { lastClerkTokenFailure } : {}),
  });
}

function safeResolveRelayClerkTokenTemplate(): string | undefined {
  try {
    return resolveRelayClerkTokenOptions()?.template;
  } catch {
    return undefined;
  }
}

function clerkTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () =>
    clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null;
}

const cleanUpCloudAccount = async (
  accountId: string | null,
  unregisterWith?: () => Promise<string | null>,
) => {
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
  const results = await Promise.all([
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
      ),
    ),
    ...(unregisterWith
      ? [
          settleAsyncResult(() =>
            runtime.runPromiseExit(unregisterAgentAwarenessDeviceForCurrentUser(unregisterWith)),
          ),
        ]
      : []),
  ]);
  for (const result of results) {
    reportAtomCommandResult(result, { label: "cloud account cleanup" });
  }
};

export const cloudAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateCloudRelayAccount,
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ source, accountId, wasActive }) =>
    cleanUpCloudAccount(accountId, wasActive ? clerkTokenReader(source) : undefined),
  prepare: async ({ accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(storedAccount);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    const lastClerkTokenFailure = observeClerkRelayTokenRequests(
      source,
      safeResolveRelayClerkTokenTemplate(),
    );
    activateCloudRelayAccount(accountId, clerkTokenReader(source), lastClerkTokenFailure);
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});

let detachClerk: (() => void) | undefined;
let switching = false;
let activatingPersonal: Promise<void> | undefined;

export function startMobileAccount(clerk: ClerkInstance | null) {
  const personal = personalRelaySession();
  if (personal) {
    activatingPersonal = restorePersonalAccount(personal);
    void activatingPersonal.catch(() => deactivateCloudRelayAccount());
  } else if (clerk) {
    detachClerk = cloudAccountService.attach(clerk);
  } else {
    deactivateCloudRelayAccount();
  }
}

async function restorePersonalAccount(personal: PersonalRelaySession) {
  const owner = JSON.stringify([personal.relayUrl, personal.accountId]);
  const stored = await getComposerCloudAccountId();
  if (stored !== null && stored !== owner) await cleanUpCloudAccount(stored);
  await restoreCloudComposerDrafts(owner);
  if (!switching) activateCloudRelayAccount(personal.accountId, () => personalRelayToken(personal));
}

export async function switchMobileRelay(
  clerk: ClerkInstance | null,
  next: PersonalRelaySession | null,
) {
  if (switching) return;
  switching = true;
  const previous = personalRelaySession();
  detachClerk?.();
  deactivateCloudRelayAccount();
  clearConnectOnboardingRequest();
  try {
    await activatingPersonal?.catch(() => undefined);
    await cleanUpCloudAccount(
      await getComposerCloudAccountId(),
      previous ? () => personalRelayToken(previous) : clerk ? clerkTokenReader(clerk) : undefined,
    );
    await saveNextMobileRelay(next);
  } catch (error) {
    switching = false;
    startMobileAccount(clerk);
    if (next) await signOutPersonalRelay(next).catch(() => undefined);
    throw error;
  }
  if (previous) await signOutPersonalRelay(previous).catch(() => undefined);
  const { reloadAppAsync } = await import("expo");
  await reloadAppAsync();
}
