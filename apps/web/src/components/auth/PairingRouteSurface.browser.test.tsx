import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  connect: vi.fn(),
  request: { host: "backend.example.com", token: "one-time", label: "" },
  submitCredential: vi.fn((_credential: string) => Promise.resolve()),
}));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", () => ({
  peekPairingTokenFromUrl: () => null,
  stripPairingTokenFromUrl: () => undefined,
  submitServerAuthCredential: (credential: string) => state.submitCredential(credential),
}));
vi.mock("../../hostedPairing", () => ({
  readHostedPairingRequest: () => state.request,
}));

import { HostedPairingRouteSurface, PairingRouteSurface } from "./PairingRouteSurface";
import { navigateAfterPairing } from "./PairingRouteSurface.logic";

it("sends a link's pairing token only after the user confirms the backend", async () => {
  state.request = { host: "backend.example.com", token: "one-time", label: "Studio Mac" };
  state.connect.mockReset();
  state.connect.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByRole("main")).toBeVisible();
  await expect.element(screen.getByText("Studio Mac")).toBeVisible();
  await expect.element(screen.getByText("https://backend.example.com")).toBeVisible();
  expect(state.connect).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Add backend" }).click();
  await vi.waitFor(() =>
    expect(state.connect).toHaveBeenCalledExactlyOnceWith({
      host: "backend.example.com",
      pairingCode: "one-time",
    }),
  );
});

it("navigates directly to the app root on browser history without reloading a router transition", () => {
  const replace = vi.fn();
  const reload = vi.fn();
  const replaceState = vi.fn();

  navigateAfterPairing(
    "/",
    {
      href: "http://127.0.0.1:7603/pair",
      replace,
      reload,
    },
    { replaceState },
  );

  expect(replace).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:7603/");
  expect(replaceState).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
});

it("replaces hash state and reloads on same-document hash history URLs", () => {
  const replace = vi.fn();
  const reload = vi.fn();
  const replaceState = vi.fn();

  navigateAfterPairing(
    "/app/index.html#/",
    {
      href: "file:///app/index.html#/pair",
      replace,
      reload,
    },
    { replaceState },
  );

  expect(replace).not.toHaveBeenCalled();
  expect(replaceState).toHaveBeenCalledExactlyOnceWith(null, "", "file:///app/index.html#/");
  expect(reload).toHaveBeenCalledTimes(1);
});

it("keeps pairing form locked after authentication succeeds and re-enables it on failure", async () => {
  state.submitCredential.mockReset();
  state.submitCredential.mockRejectedValueOnce("Invalid pairing token").mockResolvedValueOnce();
  const onAuthenticated = vi.fn();

  await using screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      }}
      onAuthenticated={onAuthenticated}
    />,
  );

  const input = screen.getByLabelText("Pairing token");
  const submit = screen.getByRole("button", { name: "Continue" });
  await input.fill("bad-token");
  await submit.click();

  await expect.element(screen.getByRole("alert")).toHaveTextContent("Invalid pairing token");
  await expect.element(submit).toBeEnabled();
  expect(onAuthenticated).not.toHaveBeenCalled();

  await input.fill("good-token");
  await submit.click();

  await vi.waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));
  await expect.element(screen.getByRole("button", { name: "Pairing..." })).toBeDisabled();
  expect(state.submitCredential).toHaveBeenCalledTimes(2);
});
