/**
 * Recreate the connection at the app root so WebSocket and cached scopes use the new pairing
 * cookie, without starting a router transition that a reload would abort.
 */
export function navigateAfterPairing(
  rootHref: string,
  location: Pick<Location, "href" | "replace" | "reload"> = window.location,
  history: Pick<History, "replaceState"> = window.history,
): void {
  const current = new URL(location.href);
  const target = new URL(rootHref, current);
  const sameDocument =
    target.protocol === current.protocol &&
    target.host === current.host &&
    target.pathname === current.pathname &&
    target.search === current.search;
  if (sameDocument) {
    history.replaceState(null, "", target.href);
    location.reload();
    return;
  }
  location.replace(target.href);
}
