import { ZipError } from "./zipError.ts";

export function checkZipDirectory(bytes: ArrayBuffer, entryLimit = 2048) {
  // Reject oversized directories before JSZip allocates objects for their entries.
  const view = new DataView(bytes);
  let directoryEnd = -1;
  let directorySize = 0;
  for (
    let offset = bytes.byteLength - 22;
    offset >= Math.max(0, bytes.byteLength - 65557);
    offset--
  ) {
    if (view.getUint32(offset, true) !== 0x06054b50) continue;
    if (offset + 22 + view.getUint16(offset + 20, true) !== bytes.byteLength)
      throw new ZipError({ code: "zip-unreadable" });
    let count = view.getUint16(offset + 10, true);
    directorySize = view.getUint32(offset + 12, true);
    let directoryOffset = view.getUint32(offset + 16, true);
    directoryEnd = offset;
    if (
      [4, 6, 8, 10].some((field) => view.getUint16(offset + field, true) === 0xffff) ||
      directorySize === 0xffffffff ||
      directoryOffset === 0xffffffff
    ) {
      const locator = offset - 20;
      const record = locator - 56;
      // JSZip uses the last locator, including signatures inside the archive comment.
      for (let candidate = bytes.byteLength - 4; candidate > locator; candidate--)
        if (view.getUint32(candidate, true) === 0x07064b50)
          throw new ZipError({ code: "zip64-unsupported" });
      if (
        record < 0 ||
        view.getUint32(locator, true) !== 0x07064b50 ||
        view.getUint32(record, true) !== 0x06064b50 ||
        view.getBigUint64(record + 4, true) !== 44n ||
        view.getUint32(record + 16, true) !== 0 ||
        view.getUint32(record + 20, true) !== 0 ||
        view.getUint32(locator + 4, true) !== 0 ||
        view.getUint32(locator + 16, true) !== 1 ||
        view.getBigUint64(locator + 8, true) !== BigInt(record)
      )
        throw new ZipError({ code: "zip64-unsupported" });
      const records = view.getBigUint64(record + 32, true);
      const size = view.getBigUint64(record + 40, true);
      const start = view.getBigUint64(record + 48, true);
      if (
        records > BigInt(entryLimit) ||
        size > BigInt(record) ||
        start > BigInt(record) ||
        view.getBigUint64(locator + 8, true) !== start + size ||
        view.getBigUint64(record + 24, true) !== records
      )
        throw new ZipError({ code: "zip64-damaged" });
      count = Number(records);
      directorySize = Number(size);
      directoryOffset = Number(start);
      directoryEnd = record;
    }
    if (count > entryLimit) throw new ZipError({ code: "archive-too-many-entries" });
    if (directoryOffset > directoryEnd - directorySize)
      throw new ZipError({ code: "zip-directory-damaged" });
    break;
  }
  if (directoryEnd < 0 || directorySize > directoryEnd)
    throw new ZipError({ code: "zip-unreadable" });
  let records = 0;
  let encrypted = false;
  // Windows PowerShell's Compress-Archive separates folders with `\`. In other archives it can be
  // part of a file name, or half of a Shift JIS or GBK character.
  let backslashPaths = true;
  for (let offset = directoryEnd - directorySize; offset < directoryEnd;) {
    if (offset + 46 > directoryEnd || view.getUint32(offset, true) !== 0x02014b50)
      throw new ZipError({ code: "zip-directory-damaged" });
    if (++records > entryLimit) throw new ZipError({ code: "archive-too-many-entries" });
    const flags = view.getUint16(offset + 8, true);
    encrypted ||= (flags & 1) !== 0;
    const nameLength = view.getUint16(offset + 28, true);
    if (nameLength > 1024) throw new ZipError({ code: "archive-path-too-long" });
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > directoryEnd) throw new ZipError({ code: "zip-directory-damaged" });
    const name = new Uint8Array(bytes, offset + 46, nameLength);
    backslashPaths &&=
      view.getUint8(offset + 5) === 0 &&
      !name.includes(0x2f) &&
      ((flags & 0x0800) !== 0 || name.every((byte) => byte < 0x80));
    offset = nextOffset;
  }
  return { encrypted, backslashPaths };
}
