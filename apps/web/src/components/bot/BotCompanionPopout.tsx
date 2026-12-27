import { useEffect, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

import { APP_DISPLAY_NAME } from "~/branding";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { registerMenuAction } from "../../shortcuts/dispatcher";
import { PortalContainerContext } from "../ui/portal-container";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { BotAmbientPanelContent } from "./BotAmbientSheet";
import { closeBotAmbientSheet, toggleBotAmbientSheet } from "./botAmbientStore";

const BOT_COMPANION_POPOUT_NAME = "t3-bot-companion";

interface BotCompanionPopoutState {
  readonly window: Window;
  readonly root: HTMLElement;
  readonly popups: HTMLElement;
  readonly cleanup: () => void;
}

let activePopout: BotCompanionPopoutState | null = null;
let openingPopout = false;
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): BotCompanionPopoutState | null {
  return activePopout;
}

function mirrorStylesIntoDocument(target: Document): () => void {
  const sourceRoot = document.documentElement;
  const targetRoot = target.documentElement;

  const syncRootAttributes = () => {
    targetRoot.className = sourceRoot.className;
    targetRoot.dir = sourceRoot.dir;
    targetRoot.lang = sourceRoot.lang;
    const style = sourceRoot.getAttribute("style");
    if (style !== null) targetRoot.setAttribute("style", style);
    else targetRoot.removeAttribute("style");
    for (const attr of Array.from(targetRoot.attributes)) {
      if (attr.name.startsWith("data-") && !sourceRoot.hasAttribute(attr.name)) {
        targetRoot.removeAttribute(attr.name);
      }
    }
    for (const attr of Array.from(sourceRoot.attributes)) {
      if (attr.name.startsWith("data-")) {
        targetRoot.setAttribute(attr.name, attr.value);
      }
    }
  };

  const syncHeadNodes = () => {
    target.head.replaceChildren();
    for (const node of document.head.querySelectorAll('link[rel="stylesheet"], style')) {
      target.head.append(target.importNode(node, true));
    }
  };

  syncRootAttributes();
  syncHeadNodes();
  target.title = `${APP_DISPLAY_NAME} · Bot`;

  const rootObserver = new MutationObserver(syncRootAttributes);
  rootObserver.observe(sourceRoot, { attributes: true });
  const headObserver = new MutationObserver(syncHeadNodes);
  headObserver.observe(document.head, { childList: true, subtree: true, characterData: true });

  return () => {
    rootObserver.disconnect();
    headObserver.disconnect();
  };
}

function closeBotCompanionPopout(): void {
  const current = activePopout;
  if (current === null) return;
  activePopout = null;
  current.cleanup();
  if (!current.window.closed) {
    current.window.close();
  }
  emitChange();
}

export async function openBotCompanionPopout(): Promise<boolean> {
  if (activePopout !== null && !activePopout.window.closed) {
    void window.desktopBridge?.revealThreadPopout(BOT_COMPANION_POPOUT_NAME);
    activePopout.window.focus();
    closeBotAmbientSheet();
    return true;
  }
  if (openingPopout || typeof window === "undefined") return false;
  openingPopout = true;
  try {
    await window.desktopBridge?.allowThreadPopout(BOT_COMPANION_POPOUT_NAME);
    const child = window.open(
      "about:blank",
      BOT_COMPANION_POPOUT_NAME,
      "popup,width=420,height=680",
    );
    if (child === null) return false;
    const stopMirroring = mirrorStylesIntoDocument(child.document);

    child.document.body.className =
      "m-0 h-screen w-screen overflow-hidden bg-popover text-popover-foreground antialiased";
    const root = child.document.createElement("div");
    root.id = "t3-bot-companion-root";
    root.className = "flex h-full w-full flex-col overflow-hidden";
    const popups = child.document.createElement("div");
    popups.id = "t3-bot-companion-popups";
    child.document.body.replaceChildren(root, popups);

    const onPageHide = () => {
      if (activePopout?.window === child) {
        closeBotCompanionPopout();
      }
    };
    const onBeforeUnloadMain = () => {
      if (!child.closed) child.close();
    };
    child.addEventListener("pagehide", onPageHide, { once: true });
    window.addEventListener("beforeunload", onBeforeUnloadMain, { once: true });

    activePopout = {
      window: child,
      root,
      popups,
      cleanup: () => {
        stopMirroring();
        child.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("beforeunload", onBeforeUnloadMain);
      },
    };
    closeBotAmbientSheet();
    emitChange();
    return true;
  } finally {
    openingPopout = false;
  }
}

/**
 * Hosts the optional always-on-top Desktop Bot Companion pop-out window and binds Electron's
 * global shortcut / Window menu `toggle-bot-panel` action. Zero subscriptions while closed.
 */
export function BotCompanionPopoutHost() {
  const popout = useSyncExternalStore(subscribe, getSnapshot, () => null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron's Window menu & OS global shortcut action
  useEffect(() => registerMenuAction("toggle-bot-panel", toggleBotAmbientSheet), []);

  if (popout === null || popout.window.closed) return null;

  return createPortal(
    <OwnerWindowContext value={popout.window}>
      <PortalContainerContext value={popout.popups}>
        <SharedTooltipProvider>
          <BotAmbientPanelContent mode="companion" onClose={closeBotCompanionPopout} />
        </SharedTooltipProvider>
      </PortalContainerContext>
    </OwnerWindowContext>,
    popout.root,
  );
}
