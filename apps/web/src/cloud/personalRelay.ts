import {
  loginPersonalRelay,
  logoutPersonalRelay,
  parsePersonalRelaySession,
  readPersonalRelayToken,
} from "@t3tools/shared/personalRelay";

const SESSION_KEY = "t3code:personal-relay:session";

function restoreSession() {
  try {
    return parsePersonalRelaySession(window.sessionStorage.getItem(SESSION_KEY));
  } catch {
    return null;
  }
}

// The runtime binds its HTTP client once. Change credentials and destination together on reload.
const session = restoreSession();
export const personalRelay = session && {
  relayUrl: session.relayUrl,
  accountId: session.accountId,
  readClerkToken: () => readPersonalRelayToken(session),
};

export function relayStorageKey(key: string) {
  return session
    ? `t3code:personal-relay:${JSON.stringify([session.relayUrl, session.accountId])}:${key}`
    : key;
}

export async function signInPersonalRelay(relayUrl: string, masterKey: string) {
  const next = await loginPersonalRelay(relayUrl, masterKey);
  try {
    window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(next));
  } catch (error) {
    await logoutPersonalRelay(next).catch(() => undefined);
    throw error;
  }
}

export async function signOutPersonalRelay() {
  if (!session) return;
  window.sessionStorage.removeItem(SESSION_KEY);
  await logoutPersonalRelay(session).catch(() => undefined);
  window.sessionStorage.removeItem(relayStorageKey("catalog"));
}
