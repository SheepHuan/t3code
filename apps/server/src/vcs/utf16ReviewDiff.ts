import type { ReviewDiffFileStat } from "@t3tools/contracts";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";

const UTF16_SAMPLE_BYTES = 512;

function isControlByte(byte: number) {
  return (byte < 32 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13) || byte === 127;
}

function detectUtf16Encoding(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  const sample = bytes.subarray(0, UTF16_SAMPLE_BYTES);
  if (!sample.includes(0)) return null;
  // Without a BOM, require at least two complete pairs with alternating NULs.
  const high = sample[0] === 0 ? 0 : 1;
  if (
    sample.length >= 4 &&
    sample.length % 2 === 0 &&
    sample.every((byte, i) => (i % 2 === high ? byte === 0 : !isControlByte(byte)))
  ) {
    return high === 0 ? "utf-16be" : "utf-16le";
  }
  return null;
}

export function decodeUtf16(bytes: Uint8Array) {
  const encoding = detectUtf16Encoding(bytes);
  if (encoding === null) return null;
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

// structuredPatch forwards the comparator to diffLines. Its ignoreWhitespace option
// only trims line ends, while Git's -w also ignores spaces and tabs inside a line.
function equalIgnoringGitWhitespace(left: string, right: string) {
  return left === right || left.replace(/[ \t\r\n]/g, "") === right.replace(/[ \t\r\n]/g, "");
}

export function utf16ReviewDiff(
  file: ReviewDiffFileStat,
  before: string,
  after: string,
  options: { ignoreWhitespace?: boolean; includePatch?: boolean },
) {
  const patchOptions = {
    context: 3,
    timeout: 20,
    comparator: options.ignoreWhitespace ? equalIgnoringGitWhitespace : undefined,
  };
  const patch = structuredPatch(
    file.changeType === "new"
      ? "/dev/null"
      : quoteGitPatchPath(`a/${file.previousPath ?? file.path}`),
    file.changeType === "deleted" ? "/dev/null" : quoteGitPatchPath(`b/${file.path}`),
    before,
    after,
    undefined,
    undefined,
    patchOptions,
  );
  if (!patch) return null;
  let additions = 0;
  let deletions = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith("+")) additions++;
      if (line.startsWith("-")) deletions++;
    }
  }
  return {
    additions,
    deletions,
    patch: options.includePatch ? formatPatch(patch, FILE_HEADERS_ONLY) : undefined,
  };
}
