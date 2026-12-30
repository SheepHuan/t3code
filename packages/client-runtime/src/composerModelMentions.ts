import { composerCodeBlockRanges } from "@t3tools/shared/composerCodeFence";
import { foldSearchText } from "@t3tools/shared/path";
import { rankModelPickerSearch, type ModelPickerSearchableModel } from "./modelSearch.ts";

const COMPOSER_MODEL_MENTION_LIMIT = 8;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const EXTRA_ENV_ESCAPE = /[!'()*[\]]/gu;

export function encodeComposerMentionEnvironmentId(environmentId: string): string {
  return encodeURIComponent(environmentId).replace(
    EXTRA_ENV_ESCAPE,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

export function decodeComposerMentionEnvironmentId(encoded: string): string | null {
  if (encoded.length === 0) return null;
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

/** Mentions can't contain spaces, so `:`, `/` and `-` split words, as in `@gpt:traex`. */
function mentionSearchQueries(query: string): ReadonlyArray<string> {
  const spaced = foldSearchText(query).replace(/[:/]+/gu, " ").trim();
  const unhyphenated = spaced.replace(/-+/gu, " ").trim();
  // One letter would fill the menu with models and push files out of it.
  if (unhyphenated.replace(/\s+/gu, "").length < 2) return [];
  return unhyphenated === spaced ? [spaced] : [spaced, unhyphenated];
}

// Every word must start a word of the model's names. Fuzzy hits would push files out of the `@` menu.
function everyWordMatcher(words: string): (searchText: string) => boolean {
  const tokens = words
    .split(/\s+/u)
    .map((token) => new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(token)}`, "u"));
  return (searchText) => tokens.every((token) => token.test(searchText));
}

/** Tests a match's `searchText` against another query by the rule `rankComposerModelMentions` uses. */
export function composerModelMentionMatcher(query: string): (searchText: string) => boolean {
  const matchers = mentionSearchQueries(query).map(everyWordMatcher);
  return (searchText) => matchers.some((matches) => matches(searchText));
}

export type ComposerModelMentionSearchable = ModelPickerSearchableModel & {
  readonly environmentLabel?: string;
};

/** Returns the models matching an `@` mention, best first. A bare `@` matches none. */
export function rankComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ComposerModelMentionSearchable,
): Array<{ readonly candidate: T; readonly searchText: string }> {
  for (const words of mentionSearchQueries(query)) {
    const matches = everyWordMatcher(words);
    const literal = candidates.flatMap((candidate) => {
      const model = toSearchable(candidate);
      const searchText = foldSearchText(
        [
          model.name,
          model.shortName,
          model.slug,
          model.subProvider,
          model.driverKind,
          model.providerDisplayName,
          model.environmentLabel,
        ].join(" "),
      );
      return matches(searchText) ? [{ candidate, searchText }] : [];
    });
    const ranked = rankModelPickerSearch(literal, words, ({ candidate }) => {
      const model = toSearchable(candidate);
      return model.environmentLabel
        ? {
            ...model,
            providerDisplayName: model.providerDisplayName
              ? `${model.providerDisplayName} ${model.environmentLabel}`
              : model.environmentLabel,
          }
        : model;
    });
    if (ranked.length > 0) return ranked.slice(0, COMPOSER_MODEL_MENTION_LIMIT);
  }
  return [];
}

/** Prompt text naming a provider instance and model (optionally on a linked environment). No `@`, which the editor turns into a file chip. */
export function formatComposerModelMention(
  instanceId: string,
  model: string,
  environmentId?: string,
): string {
  if (environmentId !== undefined && environmentId.length > 0) {
    return `model:${encodeComposerMentionEnvironmentId(environmentId)}:${instanceId}/${model}`;
  }
  return `model:${instanceId}/${model}`;
}

export interface ComposerModelMentionOccurrence {
  readonly environmentId?: string;
  readonly instanceId: string;
  readonly model: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

// Instance ids match ProviderInstanceId; an optional encoded environmentId precedes `:` before
// the instance id. Model slugs may contain `/`, as in `opencode/anthropic/opus`.
const ENV_PREFIX = "(?:([^\\s:/,\"'()\\[\\]]+):)?";
const INSTANCE_ID = "([a-zA-Z][a-zA-Z0-9_-]*)";
// A curly quote that opens a mention ends it too, as a straight one does. Elsewhere it may belong to a custom slug.
const MODEL_MENTION_PATTERN = new RegExp(
  `(?<![^\\s,(["'])model:${ENV_PREFIX}${INSTANCE_ID}\\/([^\\s,"']+)` +
    `|(?<=“)model:${ENV_PREFIX}${INSTANCE_ID}\\/([^\\s,"'”]+)` +
    `|(?<=‘)model:${ENV_PREFIX}${INSTANCE_ID}\\/([^\\s,"'’]+)`,
  "gu",
);
const CURLY_TAIL = /[.;:!?]*(?:’s|[”’])$/u;
const SENTENCE_PUNCTUATION = ".;:!?";
const CLOSING_BRACKETS: Readonly<Record<string, string>> = { ")": "(", "]": "[" };

// Slugs like `foo(bar)` or `GPT-6.1-Sol[1m]` keep balanced brackets; prose wrapping them does not.
function trimModelSlug(slug: string): string {
  let end = slug.length;
  const open: string[] = [];
  for (let index = 0; index < end; index += 1) {
    const char = slug[index]!;
    const opening = CLOSING_BRACKETS[char];
    if (char === "(" || char === "[") open.push(char);
    else if (opening !== undefined && open.pop() !== opening) end = index;
  }
  while (end > 0 && SENTENCE_PUNCTUATION.includes(slug[end - 1]!)) end -= 1;
  return slug.slice(0, end);
}

/** Finds the `model:<instance>/<model>` and `model:<env>:<instance>/<model>` references that `formatComposerModelMention` writes. */
export function collectComposerModelMentions(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  if (!text.includes("model:")) return [];
  const occurrences: ComposerModelMentionOccurrence[] = [];
  for (const match of text.matchAll(MODEL_MENTION_PATTERN)) {
    const encodedEnv = match[1] ?? match[4] ?? match[7];
    const instanceId = (match[2] ?? match[5] ?? match[8])!;
    const model = trimModelSlug((match[3] ?? match[6] ?? match[9])!);
    if (model.length === 0) continue;
    let environmentId: string | undefined;
    if (encodedEnv !== undefined) {
      const decoded = decodeComposerMentionEnvironmentId(encodedEnv);
      if (decoded === null) continue;
      environmentId = decoded;
    }
    const start = match.index;
    const prefixLength =
      "model:".length +
      (encodedEnv === undefined ? 0 : encodedEnv.length + 1) +
      instanceId.length +
      1;
    const end = start + prefixLength + model.length;
    occurrences.push({
      ...(environmentId === undefined ? {} : { environmentId }),
      instanceId,
      model,
      source: text.slice(start, end),
      start,
      end,
    });
  }
  return occurrences;
}

/**
 * The slugs a mention may name, longest first: as written, then without each closing curly quote
 * or `’s` that ends it. Only a catalog can tell `team’s` the model from the possessive of `team`.
 */
export function modelMentionSlugCandidates(model: string): ReadonlyArray<string> {
  const candidates = [model];
  for (let slug = model; CURLY_TAIL.test(slug);) {
    slug = slug.replace(CURLY_TAIL, "");
    if (slug.length === 0) break;
    candidates.push(slug);
  }
  return candidates;
}

/** `mention` under each of `modelMentionSlugCandidates`; a caller takes the first that is a known model. */
export function composerModelMentionCandidates(
  mention: ComposerModelMentionOccurrence,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  const slugs = modelMentionSlugCandidates(mention.model);
  if (slugs.length === 1) return [mention];
  return slugs.map((model) => {
    const end = mention.end - (mention.model.length - model.length);
    return { ...mention, model, source: mention.source.slice(0, end - mention.start), end };
  });
}

/** The sorted sources of every model `text` may name, for looking them up in a catalog. */
export function composerModelMentionSources(text: string): ReadonlyArray<string> {
  return [
    ...new Set(
      collectComposerModelMentions(text).flatMap((mention) =>
        composerModelMentionCandidates(mention).map((candidate) => candidate.source),
      ),
    ),
  ].sort();
}

const LINK_TAIL = "(?:’s|[.;:!?\\)\\]”’])";

/**
 * Regex source matching the known mention `sources` where `collectComposerModelMentions` and its
 * candidates find them. Native text views run it, so it keeps to syntax ICU and java.util.regex share.
 */
export function modelMentionLinkPattern(sources: ReadonlyArray<string>): string {
  const known = [...sources]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const closed = (open: string, close: string) =>
    `${LINK_TAIL}*(?<=${open}model:[^\\s,"'${open}${close}]{1,256})${close}`;
  // LRM and RLM can open a paragraph whose first word runs against the text direction.
  return `(?<![^\\s,(\\["'“‘\\u200E\\u200F])(?:${known})(?=$|[\\s,"']|${LINK_TAIL}+(?=$|[\\s,"'])|${closed("“", "”")}|${closed("‘", "’")})`;
}

/** Leaves out mentions in fenced code blocks, where the web composer and sent messages show plain code. */
function collectModelMentionsOutsideCodeBlocks(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  const mentions = collectComposerModelMentions(text);
  if (mentions.length === 0) return mentions;
  const blocks = composerCodeBlockRanges(text);
  if (blocks.length === 0) return mentions;
  return mentions.filter(
    (mention) => !blocks.some((block) => mention.start < block.end && mention.end > block.start),
  );
}

/** Writes each model mention as its label, for one-line plain text; an unknown model stays raw. */
export function composerModelMentionsToPlainText(
  text: string,
  labelFor: (source: string, mention: ComposerModelMentionOccurrence) => string | undefined,
): string {
  let result = "";
  let cursor = 0;
  for (const mention of collectModelMentionsOutsideCodeBlocks(text)) {
    for (const candidate of composerModelMentionCandidates(mention)) {
      const label = labelFor(candidate.source, candidate);
      if (label === undefined) continue;
      result += text.slice(cursor, candidate.start) + label;
      cursor = candidate.end;
      break;
    }
  }
  return result + text.slice(cursor);
}
