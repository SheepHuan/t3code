import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { linkedThreadSurface } from "../linkedThreadSurface";
import {
  selectThreadRightPanelState,
  threadSurfaceId,
  useRightPanelStore,
} from "../rightPanelStore";
import { useConnectLinkedEnvironment } from "./linkedThreadView";

const pairing = vi.hoisted(() => ({
  navigate: vi.fn(),
  finish: vi.fn(),
  openSideThread: vi.fn(),
}));

vi.mock("@effect/atom-react", () => ({
  useAtom: () => [{ phase: "idle" }, vi.fn()],
  useAtomSet: () => vi.fn(),
  useAtomValue: () => true,
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => pairing.navigate,
  useRouter: () => ({ state: { location: { href: "/env-1/thread-A" } } }),
}));
vi.mock("../connection/onboarding", () => ({
  connectPairing: "connect",
  reachesEnvironment: "reaches",
}));
vi.mock("./peerLinks", () => ({
  peerLinkEnvironment: { pairClient: { permissionAtom: vi.fn() } },
}));
vi.mock("./use-atom-command", () => ({
  useAtomCommand: (command: unknown) => {
    if (command === "connect") return pairing.finish;
    if (command === "reaches") return async () => ({ _tag: "Success", value: true });
    return async () => ({
      _tag: "Success",
      value: {
        type: "credential",
        environmentId: EnvironmentId.make("env-2"),
        label: "Remote",
        urls: ["http://127.0.0.1:1234"],
        credential: "fixture",
      },
    });
  },
}));
vi.mock("./environments", () => ({}));
vi.mock("./query", () => ({}));
vi.mock("../lib/sideChatPane", () => ({
  openSideThread: (options: {
    readonly threadRef: ReturnType<typeof scopeThreadRef>;
    readonly panelRef: ReturnType<typeof scopeThreadRef> | null;
    readonly intent?: string;
  }) => {
    pairing.openSideThread(options);
    if (options.panelRef !== null && options.intent === "panel") {
      useRightPanelStore
        .getState()
        .openThread(options.panelRef, options.threadRef.threadId, options.threadRef.environmentId);
      return "panel";
    }
    return "main";
  },
}));

const ref = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-A"));
const remoteRef = scopeThreadRef(EnvironmentId.make("env-2"), ThreadId.make("remote"));

describe("useConnectLinkedEnvironment", () => {
  it.each([
    {
      choice: "switches tabs",
      act: () => useRightPanelStore.getState().activateSurface(ref, "diff"),
      openSideCalls: 0,
      activeSurfaceId: "diff",
      isOpen: true,
    },
    {
      choice: "hides the panel",
      act: () => useRightPanelStore.getState().close(ref),
      openSideCalls: 0,
      activeSurfaceId: "diff",
      isOpen: false,
    },
    {
      choice: "keeps the linked tab selected",
      openSideCalls: 1,
      activeSurfaceId: threadSurfaceId(ref, remoteRef),
      isOpen: true,
    },
  ])(
    "respects the panel when the user $choice during pairing",
    async ({ act, openSideCalls, activeSurfaceId, isOpen }) => {
      const surface = linkedThreadSurface({
        viaEnvironmentId: ref.environmentId,
        environmentId: remoteRef.environmentId,
        threadId: remoteRef.threadId,
        label: "Remote",
        title: null,
      });
      useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
      const store = useRightPanelStore.getState();
      store.open(ref, "diff");
      store.openLinkedThread(ref, surface);
      const requested = Promise.withResolvers<void>();
      const response = Promise.withResolvers<{ _tag: "Success" }>();
      pairing.navigate.mockClear();
      pairing.openSideThread.mockClear();
      pairing.finish.mockImplementationOnce(() => {
        requested.resolve();
        return response.promise;
      });

      const result = useConnectLinkedEnvironment(ref, surface).connect();
      await requested.promise;
      act?.();
      response.resolve({ _tag: "Success" });

      expect(await result).toEqual({ type: "connected" });
      expect(pairing.navigate).not.toHaveBeenCalled();
      expect(pairing.openSideThread).toHaveBeenCalledTimes(openSideCalls);
      const panelState = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        ref,
      );
      expect(panelState).toMatchObject({
        activeSurfaceId,
        isOpen,
      });
      expect(panelState.surfaces.some((entry) => entry.id === surface.id)).toBe(false);
    },
  );
});
