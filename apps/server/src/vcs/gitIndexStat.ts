// oxlint-disable effecttsgo/node-builtin-import -- Pure helpers; the index checksum is SHA-1 over bytes.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";

export const IN_PROCESS_INDEX_MAX_BYTES = 16 * 1024 * 1024;
// Two-index path comparison runs on the event loop; larger pairs fall back to Git.
export const IN_PROCESS_INDEX_DIFF_MAX_BYTES = 1024 * 1024;

/** What Git compares in an index entry's stat data. Numbers are already truncated to 32 bits. */
export interface IndexEntryStat {
  readonly ctimeSeconds: number;
  readonly ctimeNanoseconds: number;
  readonly mtimeSeconds: number;
  readonly mtimeNanoseconds: number;
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly kind: "file" | "executable" | "symlink" | "directory" | "other";
}

export interface ParsedIndex {
  readonly bytes: Uint8Array;
  readonly entries: ReadonlyArray<{
    readonly offset: number;
    readonly path: string;
    readonly skipWorktree: boolean;
  }>;
}

export interface IndexMetadata {
  readonly flagged: boolean;
  readonly hasGitlinks: boolean;
}

const ENTRY_FIXED_BYTES = 62;
const SHA1_BYTES = 20;
const MODE_TYPE_MASK = 0o170000;
const MODE_DIRECTORY = 0o040000;
const MODE_REGULAR = 0o100000;
const MODE_SYMLINK = 0o120000;
const MODE_GITLINK = 0o160000;
const FLAG_ASSUME_VALID = 0x8000;
const FLAG_EXTENDED = 0x4000;
const FLAG_STAGE = 0x3000;
const FLAG_NAME_LENGTH = 0x0fff;
const EXTENDED_SKIP_WORKTREE = 0x4000;
// Extensions that let Git trust an entry without checking the file, or that point at another index.
const UNSAFE_EXTENSIONS = new Set(["link", "FSMN", "sdir", "UNTR"]);
// Extensions that omit or collapse tracked paths from the main entry list.
const ENTRY_LIST_UNSAFE_EXTENSIONS = new Set(["link", "sdir"]);

// A leading U+FEFF in an index path is part of the filename.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const encoder = new TextEncoder();

interface IndexCursor {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly version: number;
  readonly count: number;
  readonly bodyEnd: number;
  index: number;
  offset: number;
  entryOffset: number;
  nameStart: number;
  nameEnd: number;
  flagged: boolean;
  hasGitlinks: boolean;
}

function openIndex(bytes: Uint8Array): IndexCursor | null {
  if (bytes.length < 12 + SHA1_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] !== 0x44 || bytes[1] !== 0x49 || bytes[2] !== 0x52 || bytes[3] !== 0x43) {
    return null;
  }
  const version = view.getUint32(4);
  if (version !== 2 && version !== 3) return null;
  const bodyEnd = bytes.length - SHA1_BYTES;
  const expected = NodeCrypto.createHash("sha1").update(bytes.subarray(0, bodyEnd)).digest();
  if (!expected.equals(bytes.subarray(bodyEnd))) return null;
  return {
    bytes,
    view,
    version,
    count: view.getUint32(8),
    bodyEnd,
    index: 0,
    offset: 12,
    entryOffset: 0,
    nameStart: 0,
    nameEnd: 0,
    flagged: false,
    hasGitlinks: false,
  };
}

function advanceIndexEntry(cursor: IndexCursor, rejectDirectory: boolean): boolean {
  const { bytes, view, version, bodyEnd, offset } = cursor;
  if (offset + ENTRY_FIXED_BYTES > bodyEnd) return false;
  const modeType = view.getUint32(offset + 24) & MODE_TYPE_MASK;
  if (rejectDirectory && modeType === MODE_DIRECTORY) {
    return false;
  }
  if (modeType === MODE_GITLINK) cursor.hasGitlinks = true;
  const flags = view.getUint16(offset + 60);
  if (flags & FLAG_STAGE) return false;
  if (flags & FLAG_ASSUME_VALID) cursor.flagged = true;
  let nameStart = offset + ENTRY_FIXED_BYTES;
  if (flags & FLAG_EXTENDED) {
    if (version < 3 || nameStart + 2 > bodyEnd) return false;
    if (view.getUint16(nameStart) & EXTENDED_SKIP_WORKTREE) cursor.flagged = true;
    nameStart += 2;
  }
  const nameLength = flags & FLAG_NAME_LENGTH;
  const nameEnd =
    nameLength < FLAG_NAME_LENGTH ? nameStart + nameLength : bytes.indexOf(0, nameStart);
  if (nameEnd < 0 || nameEnd >= bodyEnd || bytes[nameEnd] !== 0) return false;
  cursor.entryOffset = offset;
  cursor.nameStart = nameStart;
  cursor.nameEnd = nameEnd;
  // Entries are NUL-padded to a multiple of eight bytes, with at least one NUL.
  cursor.offset = offset + ((nameEnd - offset + 8) & ~7);
  cursor.index++;
  return true;
}

function validateIndexExtensions(
  cursor: IndexCursor,
  unsafeExtensions: ReadonlySet<string>,
): boolean {
  const { bytes, view, bodyEnd } = cursor;
  let offset = cursor.offset;
  while (offset < bodyEnd) {
    if (offset + 8 > bodyEnd) return false;
    const firstByte = bytes[offset];
    // Git treats any extension not starting with ASCII 'A'-'Z' as required.
    if (firstByte === undefined || firstByte < 0x41 || firstByte > 0x5a) return false;
    if (unsafeExtensions.has(decoder.decode(bytes.subarray(offset, offset + 4)))) return false;
    offset += 8 + view.getUint32(offset + 4);
  }
  return offset === bodyEnd;
}

function compareByteRange(
  left: Uint8Array,
  leftStart: number,
  leftEnd: number,
  right: Uint8Array,
  rightStart: number,
  rightEnd: number,
): number {
  const leftLen = leftEnd - leftStart;
  const rightLen = rightEnd - rightStart;
  const limit = leftLen < rightLen ? leftLen : rightLen;
  for (let index = 0; index < limit; index++) {
    const diff = left[leftStart + index]! - right[rightStart + index]!;
    if (diff !== 0) return diff;
  }
  return leftLen - rightLen;
}

// Git's core.ignorecase folds ASCII letters only.
function foldAsciiByte(byte: number): number {
  return byte >= 0x41 && byte <= 0x5a ? byte + 0x20 : byte;
}

function startsWithByteRange(
  bytes: Uint8Array,
  start: number,
  end: number,
  prefix: Uint8Array,
  ignoreCase: boolean,
): boolean {
  if (end - start < prefix.length) return false;
  for (let index = 0; index < prefix.length; index++) {
    const byte = bytes[start + index]!;
    const expected = prefix[index]!;
    if (ignoreCase ? foldAsciiByte(byte) !== foldAsciiByte(expected) : byte !== expected) {
      return false;
    }
  }
  return true;
}

/**
 * Inspects a SHA-1 v2/v3 index without spawning Git, reporting assume-unchanged / skip-worktree
 * flags and gitlink entries. Allows cache extensions such as `UNTR` and `FSMN` that never hold
 * entry flags or omit entries; returns null for conflicts, v4, split, or sparse indexes so
 * callers ask Git.
 */
export function inspectIndex(bytes: Uint8Array): IndexMetadata | null {
  const cursor = openIndex(bytes);
  if (cursor === null) return null;
  while (cursor.index < cursor.count) {
    if (!advanceIndexEntry(cursor, false)) return null;
  }
  return validateIndexExtensions(cursor, ENTRY_LIST_UNSAFE_EXTENSIONS)
    ? { flagged: cursor.flagged, hasGitlinks: cursor.hasGitlinks }
    : null;
}

/**
 * Whether `candidate` has a tracked path that `base` lacks (optionally under `prefix` and
 * excluding `ignorePaths`). Returns `null` when either index cannot be decoded in-process.
 */
export function indexHasAdditionalEntries(
  candidate: Uint8Array,
  base: Uint8Array | null,
  options?: {
    readonly prefix?: string;
    readonly ignoreCase?: boolean;
    readonly ignorePaths?: ReadonlySet<string>;
  },
): boolean | null {
  if (
    base !== null &&
    candidate.length === base.length &&
    NodeBuffer.Buffer.compare(candidate, base) === 0
  ) {
    return false;
  }
  const candidateCursor = openIndex(candidate);
  if (candidateCursor === null) return null;
  const baseCursor = base === null ? null : openIndex(base);
  if (base !== null && baseCursor === null) return null;

  const prefix = options?.prefix ?? "";
  const prefixBytes = prefix !== "" ? encoder.encode(prefix) : undefined;
  const ignoreCase = options?.ignoreCase === true;
  const ignorePaths = options?.ignorePaths;

  let baseLoaded = false;
  let basePrevStart = -1;
  let basePrevEnd = -1;
  const nextBase = (): boolean | null => {
    if (baseCursor === null || baseCursor.index >= baseCursor.count) {
      baseLoaded = false;
      return false;
    }
    if (!advanceIndexEntry(baseCursor, true)) return null;
    if (
      basePrevStart >= 0 &&
      compareByteRange(
        baseCursor.bytes,
        basePrevStart,
        basePrevEnd,
        baseCursor.bytes,
        baseCursor.nameStart,
        baseCursor.nameEnd,
      ) >= 0
    ) {
      return null;
    }
    basePrevStart = baseCursor.nameStart;
    basePrevEnd = baseCursor.nameEnd;
    baseLoaded = true;
    return true;
  };

  let hasAdditional = false;
  let candidatePrevStart = -1;
  let candidatePrevEnd = -1;
  while (candidateCursor.index < candidateCursor.count) {
    if (!advanceIndexEntry(candidateCursor, true)) return null;
    if (
      candidatePrevStart >= 0 &&
      compareByteRange(
        candidateCursor.bytes,
        candidatePrevStart,
        candidatePrevEnd,
        candidateCursor.bytes,
        candidateCursor.nameStart,
        candidateCursor.nameEnd,
      ) >= 0
    ) {
      return null;
    }
    candidatePrevStart = candidateCursor.nameStart;
    candidatePrevEnd = candidateCursor.nameEnd;
    if (hasAdditional) continue;
    if (
      prefixBytes !== undefined &&
      !startsWithByteRange(
        candidateCursor.bytes,
        candidateCursor.nameStart,
        candidateCursor.nameEnd,
        prefixBytes,
        ignoreCase,
      )
    ) {
      continue;
    }
    let matched = false;
    if (baseCursor !== null) {
      while (true) {
        if (!baseLoaded) {
          const advanced = nextBase();
          if (advanced === null) return null;
          if (!advanced) break;
        }
        const cmp = compareByteRange(
          baseCursor.bytes,
          baseCursor.nameStart,
          baseCursor.nameEnd,
          candidateCursor.bytes,
          candidateCursor.nameStart,
          candidateCursor.nameEnd,
        );
        if (cmp < 0) {
          baseLoaded = false;
          continue;
        }
        if (cmp === 0) {
          baseLoaded = false;
          matched = true;
        }
        break;
      }
    }
    if (matched) continue;
    if (
      ignorePaths !== undefined &&
      ignorePaths.size > 0 &&
      ignorePaths.has(
        decoder.decode(
          candidateCursor.bytes.subarray(candidateCursor.nameStart, candidateCursor.nameEnd),
        ),
      )
    ) {
      continue;
    }
    hasAdditional = true;
  }

  if (baseCursor !== null) {
    while (baseCursor.index < baseCursor.count) {
      if (nextBase() === null) return null;
    }
    if (!validateIndexExtensions(baseCursor, ENTRY_LIST_UNSAFE_EXTENSIONS)) return null;
  }
  if (!validateIndexExtensions(candidateCursor, ENTRY_LIST_UNSAFE_EXTENSIONS)) return null;
  return hasAdditional;
}

/**
 * Reads a SHA-1 index that T3 wrote itself (versions 2 and 3; 4 when explicitly allowed). Other
 * layouts, including conflicts, split indexes and fsmonitor data, return null so callers use Git.
 */
export function parseIndex(
  bytes: Uint8Array,
  options?: { readonly allowVersion4?: boolean },
): ParsedIndex | null {
  if (bytes.length < 12 + SHA1_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (decoder.decode(bytes.subarray(0, 4)) !== "DIRC") return null;
  const version = view.getUint32(4);
  if (version !== 2 && version !== 3 && !(version === 4 && options?.allowVersion4)) return null;
  const expected = NodeCrypto.createHash("sha1")
    .update(bytes.subarray(0, bytes.length - SHA1_BYTES))
    .digest();
  if (!expected.equals(bytes.subarray(bytes.length - SHA1_BYTES))) return null;

  const count = view.getUint32(8);
  const entries: Array<{ offset: number; path: string; skipWorktree: boolean }> = [];
  let offset = 12;
  let previousName: Uint8Array = new Uint8Array();
  for (let index = 0; index < count; index++) {
    if (offset + ENTRY_FIXED_BYTES > bytes.length - SHA1_BYTES) return null;
    const flags = view.getUint16(offset + 60);
    if (flags & (FLAG_ASSUME_VALID | FLAG_STAGE)) return null;
    let nameStart = offset + ENTRY_FIXED_BYTES;
    let skipWorktree = false;
    if (flags & FLAG_EXTENDED) {
      if (version < 3 || nameStart + 2 > bytes.length - SHA1_BYTES) {
        return null;
      }
      skipWorktree = (view.getUint16(nameStart) & EXTENDED_SKIP_WORKTREE) !== 0;
      nameStart += 2;
    }
    if (version === 4) {
      // Version 4 removes a variable-length suffix from the previous raw path before appending
      // this entry's NUL-terminated suffix. It has no alignment padding.
      const dataEnd = bytes.length - SHA1_BYTES;
      if (nameStart >= dataEnd) return null;
      let next = bytes[nameStart++]!;
      let remove = next & 0x7f;
      while (next >= 0x80) {
        if (nameStart >= dataEnd || remove >= previousName.length) return null;
        next = bytes[nameStart++]!;
        remove = (remove + 1) * 128 + (next & 0x7f);
      }
      const end = bytes.indexOf(0, nameStart);
      if (remove > previousName.length || end === -1 || end >= dataEnd) return null;
      const kept = previousName.length - remove;
      const name = new Uint8Array(kept + end - nameStart);
      name.set(previousName.subarray(0, kept));
      name.set(bytes.subarray(nameStart, end), kept);
      if (name.length === 0) return null;
      entries.push({ offset, path: decoder.decode(name), skipWorktree });
      previousName = name;
      offset = end + 1;
      continue;
    }
    const nameLength = flags & FLAG_NAME_LENGTH;
    const nameEnd =
      nameLength < FLAG_NAME_LENGTH ? nameStart + nameLength : bytes.indexOf(0, nameStart);
    if (nameEnd < 0 || bytes[nameEnd] !== 0) return null;
    entries.push({
      offset,
      path: decoder.decode(bytes.subarray(nameStart, nameEnd)),
      skipWorktree,
    });
    // Entries are NUL-padded to a multiple of eight bytes, with at least one NUL.
    offset += (nameEnd - offset + 8) & ~7;
  }

  // Extensions follow the entries as a 4-byte signature and a 4-byte length.
  while (offset < bytes.length - SHA1_BYTES) {
    if (offset + 8 > bytes.length - SHA1_BYTES) return null;
    const firstByte = bytes[offset];
    if (firstByte === undefined || firstByte < 0x41 || firstByte > 0x5a) return null;
    if (UNSAFE_EXTENSIONS.has(decoder.decode(bytes.subarray(offset, offset + 4)))) return null;
    offset += 8 + view.getUint32(offset + 4);
  }
  return offset === bytes.length - SHA1_BYTES ? { bytes, entries } : null;
}

function kindForMode(mode: number): IndexEntryStat["kind"] {
  switch (mode & MODE_TYPE_MASK) {
    case MODE_REGULAR:
      return mode & 0o111 ? "executable" : "file";
    case MODE_SYMLINK:
      return "symlink";
    case MODE_GITLINK:
      return "directory";
    default:
      return "other";
  }
}

function matchesEntryKind(
  statKind: IndexEntryStat["kind"],
  entryKind: IndexEntryStat["kind"],
  ignoreFileMode: boolean,
): boolean {
  if (statKind === entryKind) return true;
  if (
    ignoreFileMode &&
    (statKind === "file" || statKind === "executable") &&
    (entryKind === "file" || entryKind === "executable")
  ) {
    return true;
  }
  return false;
}

export function invalidateChangedIndexStats(
  parsed: ParsedIndex,
  stats: ReadonlyArray<IndexEntryStat | undefined>,
  timestamp: number,
  options?: { readonly ignoreFileMode?: boolean },
): Uint8Array {
  const ignoreFileMode = options?.ignoreFileMode === true;
  const bytes = new Uint8Array(parsed.bytes);
  const view = new DataView(bytes.buffer);
  for (const [index, entry] of parsed.entries.entries()) {
    if (entry.skipWorktree) continue;
    const stat = stats[index];
    const fields =
      stat &&
      ([
        [0, stat.ctimeSeconds],
        [4, stat.ctimeNanoseconds],
        [8, stat.mtimeSeconds],
        [12, stat.mtimeNanoseconds],
        [16, stat.dev],
        [20, stat.ino],
        [28, stat.uid],
        [32, stat.gid],
        [36, stat.size],
      ] as const);
    if (
      stat &&
      stat.kind !== "directory" &&
      matchesEntryKind(stat.kind, kindForMode(view.getUint32(entry.offset + 24)), ignoreFileMode) &&
      stat.mtimeSeconds < timestamp &&
      fields?.every(([offset, value]) => view.getUint32(entry.offset + offset) === value)
    )
      continue;
    // Preserve mode and object identity; zero stat data makes Git reread the file.
    for (const offset of [0, 4, 8, 12, 16, 20, 28, 32, 36])
      view.setUint32(entry.offset + offset, 0);
  }
  bytes.set(
    NodeCrypto.createHash("sha1")
      .update(bytes.subarray(0, bytes.length - SHA1_BYTES))
      .digest(),
    bytes.length - SHA1_BYTES,
  );
  return bytes;
}

/**
 * Returns a copy of the index with each entry's stat data replaced by `stats[i]`, so Git trusts
 * files it did not write itself. With `verify`, an entry whose recorded mtime, size or type
 * differs from its file makes the result null: the files no longer match what Git checked out.
 * A missing stat (an uninitialized submodule folder) keeps the entry's recorded data.
 */
export function restatIndex(
  parsed: ParsedIndex,
  stats: ReadonlyArray<IndexEntryStat | undefined>,
  options: { readonly verify: boolean },
): Uint8Array | null {
  const bytes = new Uint8Array(parsed.bytes);
  const view = new DataView(bytes.buffer);
  // Two tracked paths on one file, as on a case-insensitive volume, cannot both match.
  const files = new Set<string>();
  for (const [index, entry] of parsed.entries.entries()) {
    const stat = stats[index];
    const offset = entry.offset;
    if (entry.skipWorktree) {
      if (stat !== undefined) return null;
      continue;
    }
    const kind = kindForMode(view.getUint32(offset + 24));
    if (stat === undefined) {
      if (kind !== "directory") return null;
      continue;
    }
    if (stat.kind !== kind) return null;
    if (kind !== "directory") {
      const file = `${stat.dev}:${stat.ino}`;
      if (files.has(file)) return null;
      files.add(file);
    }
    if (
      options.verify &&
      kind !== "directory" &&
      (view.getUint32(offset + 8) !== stat.mtimeSeconds ||
        view.getUint32(offset + 12) !== stat.mtimeNanoseconds ||
        view.getUint32(offset + 36) !== stat.size)
    ) {
      return null;
    }
    view.setUint32(offset, stat.ctimeSeconds);
    view.setUint32(offset + 4, stat.ctimeNanoseconds);
    view.setUint32(offset + 8, stat.mtimeSeconds);
    view.setUint32(offset + 12, stat.mtimeNanoseconds);
    view.setUint32(offset + 16, stat.dev);
    view.setUint32(offset + 20, stat.ino);
    view.setUint32(offset + 28, stat.uid);
    view.setUint32(offset + 32, stat.gid);
    view.setUint32(offset + 36, stat.size);
  }
  bytes.set(
    NodeCrypto.createHash("sha1")
      .update(bytes.subarray(0, bytes.length - SHA1_BYTES))
      .digest(),
    bytes.length - SHA1_BYTES,
  );
  return bytes;
}

const U32 = 0xffff_ffffn;
const BILLION = 1_000_000_000n;

/** Converts a bigint `lstat` result the way Git does: each field truncated to 32 bits. */
export function indexEntryStat(stat: {
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly uid: bigint;
  readonly gid: bigint;
  readonly size: bigint;
  readonly mode: bigint;
}): IndexEntryStat {
  const type = Number(stat.mode) & MODE_TYPE_MASK;
  return {
    ctimeSeconds: Number((stat.ctimeNs / BILLION) & U32),
    ctimeNanoseconds: Number(stat.ctimeNs % BILLION),
    mtimeSeconds: Number((stat.mtimeNs / BILLION) & U32),
    mtimeNanoseconds: Number(stat.mtimeNs % BILLION),
    dev: Number(stat.dev & U32),
    ino: Number(stat.ino & U32),
    uid: Number(stat.uid & U32),
    gid: Number(stat.gid & U32),
    size: Number(stat.size & U32),
    kind:
      type === MODE_REGULAR
        ? Number(stat.mode) & 0o111
          ? "executable"
          : "file"
        : type === MODE_SYMLINK
          ? "symlink"
          : type === 0o040000
            ? "directory"
            : "other",
  };
}
