import { composerCodeBlockRanges } from "./composerEditor/codeFence.ts";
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
  const spaced = query.toLowerCase().normalize("NFC").replace(/[:/]+/gu, " ").trim();
  const unhyphenated = spaced.replace(/-+/gu, " ").trim();
  // One letter would fill the menu with models and push files out of it.
  if (unhyphenated.replace(/\s+/gu, "").length < 2) return [];
  return unhyphenated === spaced ? [spaced] : [spaced, unhyphenated];
}

export type ComposerModelMentionSearchable = ModelPickerSearchableModel & {
  readonly environmentLabel?: string;
};

/** Returns the models matching an `@` mention, best first. A bare `@` matches none. */
export function rankComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ComposerModelMentionSearchable,
): T[] {
  for (const words of mentionSearchQueries(query)) {
    // Every word must start a word of the model's names. Fuzzy hits would push files out of the `@` menu.
    const tokens = words
      .split(/\s+/u)
      .map((token) => new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(token)}`, "u"));
    const literal = candidates.filter((candidate) => {
      const model = toSearchable(candidate);
      const haystack = [
        model.name,
        model.shortName,
        model.slug,
        model.subProvider,
        model.driverKind,
        model.providerDisplayName,
        model.environmentLabel,
      ]
        .join(" ")
        .toLowerCase()
        .normalize("NFC");
      return tokens.every((token) => token.test(haystack));
    });
    const ranked = rankModelPickerSearch(literal, words, (candidate) => {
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
// the instance id. Everything after the first `/` is the model slug (e.g. `opencode/anthropic/opus`).
const MODEL_MENTION_PATTERN =
  /(?<![^\s,(["'])model:(?:([^\s:/,"'()[\]]+):)?([a-zA-Z][a-zA-Z0-9_-]*)\/([^\s,"']+)/gu;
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
    const encodedEnv = match[1];
    const instanceId = match[2]!;
    const model = trimModelSlug(match[3]!);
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
    const label = labelFor(mention.source, mention);
    if (label === undefined) continue;
    result += text.slice(cursor, mention.start) + label;
    cursor = mention.end;
  }
  return result + text.slice(cursor);
}
