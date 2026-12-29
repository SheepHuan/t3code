import type { EnvironmentId } from "@t3tools/contracts";
import { threadTitleMatchesQuery } from "@t3tools/client-runtime/state/thread-search";
import { normalizeThreadSearchQuery } from "@t3tools/shared/String";

import { normalizeSearchText } from "~/lib/utils";

/**
 * Matches a thread link picker's query word by word like the server search, or as a whole phrase in
 * the reader's locale or with accents folded away. 2 for the phrase, 1 for its words only, else 0.
 */
export function threadLinkMatcher(query: string, locale?: string) {
  const localQuery = query.trim().toLocaleLowerCase(locale);
  if (localQuery === "") return () => 2;
  const foldedQuery = normalizeSearchText(query);
  // Cut like the server's query: the word match folds a longer one again for every title.
  const wordQuery = normalizeThreadSearchQuery(query);
  // Only a query without words, such as a lone quotation mark, matches an empty title, and then all.
  const hasWords = !threadTitleMatchesQuery("", wordQuery);
  return (text: string) =>
    text.toLocaleLowerCase(locale).includes(localQuery) ||
    normalizeSearchText(text).includes(foldedQuery)
      ? 2
      : Number(hasWords && threadTitleMatchesQuery(text, wordQuery));
}

/** The link is stored on `environmentId`, so a thread on another environment is never a candidate. */
export function threadLinkCandidates<
  Thread extends {
    readonly environmentId: EnvironmentId;
    readonly archivedAt: string | null;
    readonly updatedAt: string;
  },
>(threads: readonly Thread[], environmentId: EnvironmentId, rank: (thread: Thread) => number) {
  const activeRank = (thread: Thread) => (thread.archivedAt === null ? rank(thread) : 0);
  const candidates = threads
    .filter((thread) => thread.environmentId === environmentId)
    .map((thread) => ({ thread, rank: activeRank(thread) }))
    .filter((match) => match.rank > 0)
    .toSorted((a, b) => b.rank - a.rank || b.thread.updatedAt.localeCompare(a.thread.updatedAt))
    .map((match) => match.thread);
  return {
    candidates,
    matchesElsewhere:
      candidates.length === 0 &&
      threads.some((thread) => thread.environmentId !== environmentId && activeRank(thread) > 0),
  };
}
