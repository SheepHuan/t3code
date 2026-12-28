const DISALLOWED_RAW_URL_CHARS = /[\s\p{C}<>`"\\{}|^]/u;

const MATCHED_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
  ["`", "`"],
  ['"', '"'],
  ["'", "'"],
  ["<", ">"],
  ["(", ")"],
  ["[", "]"],
  ["（", "）"],
  ["「", "」"],
  ["『", "』"],
  ["【", "】"],
];

export function isWebUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export function parseStandaloneWebUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  if (DISALLOWED_RAW_URL_CHARS.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (
      parsed.hostname.length === 0 ||
      parsed.hostname.startsWith(".") ||
      parsed.hostname.endsWith(".") ||
      parsed.hostname.includes("..")
    ) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

const TRAILING_SELECTION_PUNCTUATION = /[.,;:!?。，；：！？、））」』】]+$/u;

export function extractSelectedWebUrl(raw: string): string | null {
  let candidate = raw.trim().replace(/[.,;:!?。，；：！？、]+$/u, "");
  if (candidate.length === 0) return null;
  let unwrapped = true;
  while (unwrapped && candidate.length >= 2) {
    unwrapped = false;
    for (const [open, close] of MATCHED_WRAPPERS) {
      if (candidate.startsWith(open) && candidate.endsWith(close)) {
        candidate = candidate.slice(open.length, candidate.length - close.length).trim();
        unwrapped = true;
        break;
      }
    }
  }
  if (!/^https?:\/\//i.test(candidate)) return null;
  let previous = "";
  while (candidate !== previous) {
    previous = candidate;
    candidate = candidate.replace(TRAILING_SELECTION_PUNCTUATION, "");
    while (
      candidate.endsWith(")") &&
      (candidate.match(/\)/g)?.length ?? 0) > (candidate.match(/\(/g)?.length ?? 0)
    ) {
      candidate = candidate.slice(0, -1);
    }
  }
  return parseStandaloneWebUrl(candidate);
}
