import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { personalRelay, signInPersonalRelay, signOutPersonalRelay } from "~/cloud/personalRelay";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function RelaySettings() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const urlId = useId();
  const keyId = useId();

  const signIn = async (form: HTMLFormElement) => {
    const data = new FormData(form);
    const relayUrl = normalizeSecureRelayUrl(String(data.get("relayUrl") ?? ""));
    if (!relayUrl) {
      setError(gt`Enter an HTTPS relay URL without a path, query, or credentials.`);
      return;
    }
    const key = String(data.get("masterKey") ?? "").trim();
    if (!key) {
      setError(gt`Enter your personal key.`);
      return;
    }
    setError(null);
    setBusy(true);
    const result = await settlePromise(() => signInPersonalRelay(relayUrl, key));
    if (result._tag === "Success") {
      window.location.reload();
      return;
    }
    setBusy(false);
    setError(gt`Could not sign in. Check your relay URL, personal key, and browser storage.`);
  };

  const signOut = async () => {
    setBusy(true);
    const result = await settlePromise(signOutPersonalRelay);
    if (result._tag === "Success") {
      window.location.reload();
      return;
    }
    setBusy(false);
    setError(gt`Could not clear the personal relay session. Check your browser storage.`);
  };

  return (
    <SettingsSection {...setting("relay-mode")}>
      <SettingsRow
        title={personalRelay ? gt`Personal relay` : gt`Official relay`}
        description={
          personalRelay ? (
            <span className="break-all" data-privacy="project">
              {personalRelay.relayUrl}
            </span>
          ) : hasCloudPublicConfig() ? (
            gt`Use your T3 Connect account on this device.`
          ) : (
            gt`Official sign-in is unavailable here. You can still use a personal relay.`
          )
        }
        status={
          error && personalRelay ? (
            <span role="alert" className="text-destructive">
              {error}
            </span>
          ) : null
        }
        control={
          personalRelay ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void signOut()}>
              <T>Sign out and switch to official</T>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              aria-expanded={editing}
              onClick={() => {
                setEditing(!editing);
                setError(null);
              }}
            >
              {editing ? gt`Cancel` : gt`Use a personal relay`}
            </Button>
          )
        }
      >
        {editing ? (
          <form
            autoComplete="off"
            className="grid gap-3 pt-3 pb-3 sm:pt-1"
            onSubmit={(event) => {
              event.preventDefault();
              void signIn(event.currentTarget);
            }}
          >
            <p className="text-sm text-muted-foreground">
              <T>
                Only use a relay you trust. Signing in reloads this window and keeps its connections
                separate for this session.
              </T>
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor={urlId}>
                  <T>Relay URL</T>
                </Label>
                <Input
                  id={urlId}
                  name="relayUrl"
                  type="url"
                  required
                  disabled={busy}
                  placeholder="https://relay.example.com"
                  spellCheck={false}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={keyId}>
                  <T>Personal key</T>
                </Label>
                <Input
                  id={keyId}
                  name="masterKey"
                  type="password"
                  autoComplete="new-password"
                  required
                  disabled={busy}
                />
              </div>
            </div>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            <div className="flex justify-end">
              <Button size="sm" type="submit" disabled={busy}>
                {busy ? gt`Signing in…` : gt`Sign in`}
              </Button>
            </div>
          </form>
        ) : null}
      </SettingsRow>
    </SettingsSection>
  );
}
