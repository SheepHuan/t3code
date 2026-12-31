import {
  parsePersonalRelaySession,
  loginPersonalRelay,
  readPersonalRelayToken,
  logoutPersonalRelay,
  type PersonalRelaySession,
} from "@t3tools/shared/personalRelay";

const SESSION_KEY = "t3code.personal-relay.session";

// A runtime has exactly one relay. Switching saves the next session and reloads the
// app, so even outstanding requests and headless tasks keep their original issuer.
let session: PersonalRelaySession | null = null;
let unavailable = false;
let restored: Promise<void> | undefined;

export function restoreMobileRelay() {
  restored ??= import("expo-secure-store")
    .then((store) => store.getItemAsync(SESSION_KEY))
    .then(
      (raw) => {
        session = parsePersonalRelaySession(raw);
        unavailable = raw !== null && !session;
      },
      () => {
        unavailable = true;
      },
    );
  return restored;
}

export function personalRelaySession() {
  return session;
}

export function relayStorageUnavailable() {
  return unavailable;
}

export async function saveNextMobileRelay(next: PersonalRelaySession | null) {
  const SecureStore = await import("expo-secure-store");
  if (next) {
    await SecureStore.setItemAsync(SESSION_KEY, JSON.stringify(next), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  } else {
    await SecureStore.deleteItemAsync(SESSION_KEY);
  }
}

export const personalRelayFetch: typeof fetch = (input, init) =>
  import("expo/fetch").then(({ fetch: expoFetch }) =>
    expoFetch(input, { ...init, credentials: "omit", redirect: "error" }),
  );

export const signInPersonalRelay = (url: string, key: string) =>
  loginPersonalRelay(url, key, personalRelayFetch);
export const personalRelayToken = (current: PersonalRelaySession) =>
  readPersonalRelayToken(current, personalRelayFetch);
export const signOutPersonalRelay = (current: PersonalRelaySession) =>
  logoutPersonalRelay(current, personalRelayFetch);
