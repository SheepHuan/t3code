import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { supportsRelayPush } from "../agent-awareness/capabilities";
import { personalRelaySession, relayStorageUnavailable, signInPersonalRelay } from "./mobileRelay";
import { cloudClerk } from "./clerkInstance";
import { switchMobileRelay } from "./cloudAccountService";
import { hasCloudPublicConfig } from "./publicConfig";

import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T3 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
function ClerkAccountView(props: { readonly onClose: () => void }) {
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  // Fixed once Clerk loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);
  const { onClose } = props;

  // Clerk reports sign-in and sign-out only through its auth store (the native views and the
  // T3 Connect page can each change it), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when Clerk's auth store reports a sign-in or sign-out
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {shownSignedIn === null ? null : shownSignedIn ? (
        <UserProfileView
          customPages={USER_PROFILE_CUSTOM_PAGES}
          isDismissible={false}
          onHostBack={onClose}
        />
      ) : (
        <AuthView isDismissible={false} onHostBack={onClose} />
      )}
    </View>
  );
}

export function AccountView({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const personal = personalRelaySession();
  const [showPersonal, setShowPersonal] = useState(!hasCloudPublicConfig() || !!personal);
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const unavailable = relayStorageUnavailable();

  async function submit() {
    setBusy(true);
    setError(null);
    const login =
      personal || unavailable ? null : await settlePromise(() => signInPersonalRelay(url, key));
    if (login?._tag === "Failure") {
      setError(gt`Could not sign in. Check your HTTPS URL and access key.`);
      setBusy(false);
      return;
    }
    setKey("");
    const result = await settlePromise(() => switchMobileRelay(cloudClerk, login?.value ?? null));
    if (result._tag === "Failure") {
      setError(gt`Could not switch relays. Restart the app and try again.`);
      setBusy(false);
    }
  }

  return (
    <View collapsable={false} className="flex-1 bg-sheet" style={{ paddingTop: insets.top }}>
      <View className="flex-row items-center gap-2 px-4 py-2">
        <AppText className="flex-1 font-t3-bold text-base text-foreground">
          {showPersonal ? gt`Personal relay` : gt`Official T3 Connect`}
        </AppText>
        <Button
          tone="text"
          disabled={busy}
          label={showPersonal ? gt`Close` : gt`Use a personal relay`}
          onPress={showPersonal ? onClose : () => setShowPersonal(true)}
        />
      </View>
      {showPersonal ? (
        <ScreenScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="gap-4 px-5 pt-4 pb-10"
          automaticallyAdjustKeyboardInsets
        >
          {personal ? (
            <>
              <AppText selectable className="text-base text-foreground">
                {personal.relayUrl}
              </AppText>
              {!supportsRelayPush() ? (
                <AppText className="text-sm text-foreground-muted">
                  {gt`Personal relay notifications require an Android build with a matching Firebase project.`}
                </AppText>
              ) : null}
            </>
          ) : unavailable ? (
            <AppText className="text-base text-foreground">
              {gt`Could not read the saved relay session. Restart to retry, or clear the session to return to T3 Connect.`}
            </AppText>
          ) : (
            <>
              <AppTextInput
                accessibilityLabel={gt`Relay HTTPS URL`}
                placeholder="https://relay.example.com"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                editable={!busy}
                value={url}
                onChangeText={setUrl}
                className="rounded-xl bg-grouped-card px-4 py-3 text-base text-foreground"
              />
              <AppTextInput
                accessibilityLabel={gt`Access key`}
                placeholder={gt`Access key`}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                secureTextEntry
                editable={!busy}
                value={key}
                onChangeText={setKey}
                className="rounded-xl bg-grouped-card px-4 py-3 text-base text-foreground"
              />
            </>
          )}
          <AppText className="text-sm text-foreground-muted">
            {gt`Switching relays restarts the app. Direct connections are kept.`}
          </AppText>
          {error ? (
            <AppText accessibilityLiveRegion="polite" className="text-sm text-danger-foreground">
              {error}
            </AppText>
          ) : null}
          <Button
            fullWidth
            tone="primary"
            loading={busy}
            disabled={!personal && !unavailable && (!url.trim() || !key.trim())}
            label={personal || unavailable ? gt`Sign out and return to T3 Connect` : gt`Sign in`}
            onPress={() => void submit()}
          />
          {!personal && hasCloudPublicConfig() ? (
            <Button
              fullWidth
              tone="text"
              label={gt`Official T3 Connect`}
              disabled={busy}
              onPress={() => setShowPersonal(false)}
            />
          ) : null}
        </ScreenScrollView>
      ) : (
        <ClerkAccountView onClose={onClose} />
      )}
    </View>
  );
}
