import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { useGT, useMessages } from "gt-react";
import type { Nodes } from "hast";
import { QuoteIcon } from "lucide-react";
import { useState } from "react";

import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { formatFileCommentRange, nextFileCommentId } from "./fileCommentAnnotations";
import {
  FileSelectionToolbar,
  type FileLineSelectionRange,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";
import { countLineBreaks } from "./fullFileText";
import type { MarkdownPiece } from "./markdownPieces";
import type { ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";

function toNormalizedOffset(raw: string, rawOffset: number): number {
  if (rawOffset <= 0 || !raw.includes("\r")) return rawOffset;
  let crlfCount = 0;
  for (let index = 0; index < rawOffset && index < raw.length; index++) {
    if (raw.charCodeAt(index) === 13 && raw.charCodeAt(index + 1) === 10) {
      crlfCount += 1;
    }
  }
  return rawOffset - crlfCount;
}

function isFootnotesOnlyPiece(piece: MarkdownPiece): boolean {
  if (piece.plainText !== undefined) return false;
  const elements = piece.tree.children.filter((child) => child.type === "element");
  return (
    elements.length > 0 &&
    elements.every(
      (child) => child.tagName === "section" && child.properties.dataFootnotes !== undefined,
    )
  );
}

function collectPieceTokens(piece: MarkdownPiece): string[] {
  const tokens: string[] = [];
  const pushText = (value: string) => {
    for (const line of value.split("\n")) {
      const token = line.trim();
      if (token) tokens.push(token);
    }
  };
  if (piece.plainText !== undefined) {
    pushText(piece.plainText);
    return tokens;
  }
  const visit = (current: Nodes) => {
    if (current.type === "text") {
      pushText(current.value);
      return;
    }
    if (current.type !== "element" && current.type !== "root") return;
    if (
      current.type === "element" &&
      (current.tagName === "button" ||
        current.tagName === "svg" ||
        current.properties.role === "button" ||
        (current.tagName === "section" && current.properties.dataFootnotes !== undefined) ||
        (Array.isArray(current.properties.className) &&
          current.properties.className.includes("sr-only")))
    ) {
      return;
    }
    for (const child of current.children) visit(child);
  };
  visit(piece.tree);
  return tokens;
}

function pieceSourceWindow(
  fullText: string,
  normalizedFull: string,
  pieces: readonly MarkdownPiece[],
  index: number,
): readonly [number, number] {
  if (pieces.length <= 1) return [0, normalizedFull.length];
  const piece = pieces[index]!;
  const ownStart = piece.source.length > 0 ? toNormalizedOffset(fullText, piece.start) : null;
  const ownEnd = ownStart !== null ? ownStart + piece.source.replace(/\r\n?/g, "\n").length : null;
  let windowStart = 0;
  for (let i = 0; i < index; i++) {
    const previous = pieces[i]!;
    if (isFootnotesOnlyPiece(previous)) continue;
    let cursor = windowStart;
    if (previous.source.length > 0) {
      const prevStart = toNormalizedOffset(fullText, previous.start);
      if (prevStart > cursor && (ownStart === null || prevStart <= ownStart)) {
        cursor = prevStart;
      }
      const prevEnd = prevStart + previous.source.replace(/\r\n?/g, "\n").length;
      if (prevEnd > windowStart && (ownStart === null || prevEnd <= ownStart)) {
        windowStart = prevEnd;
      }
    }
    for (const token of collectPieceTokens(previous)) {
      const found = normalizedFull.indexOf(token, cursor);
      if (found < 0) continue;
      const next = found + token.length;
      if (ownStart !== null && next > ownStart) break;
      cursor = next;
    }
    if (cursor > windowStart) windowStart = cursor;
  }
  let windowEnd = normalizedFull.length;
  for (let i = pieces.length - 1; i > index; i--) {
    const following = pieces[i]!;
    if (isFootnotesOnlyPiece(following)) continue;
    const lowerBound = ownEnd ?? windowStart;
    let limit = windowEnd;
    if (following.source.length > 0) {
      const nextStart = toNormalizedOffset(fullText, following.start);
      if (nextStart < windowEnd && nextStart >= lowerBound) {
        windowEnd = nextStart;
      }
      const nextEnd = nextStart + following.source.replace(/\r\n?/g, "\n").length;
      if (nextEnd < limit && nextEnd >= lowerBound) {
        limit = nextEnd;
      }
    }
    for (const token of collectPieceTokens(following).reverse()) {
      if (limit < token.length) break;
      const found = normalizedFull.lastIndexOf(token, limit - token.length);
      if (found < lowerBound) continue;
      limit = found;
    }
    if (limit < windowEnd) windowEnd = limit;
  }
  return windowEnd > windowStart ? [windowStart, windowEnd] : [0, normalizedFull.length];
}

function findMatchInSource(
  source: string,
  row: HTMLElement,
  node: Node,
  start: number,
  target: string,
): number | null {
  let match = source.indexOf(target);
  if (match < 0) return null;
  if (match !== source.lastIndexOf(target)) {
    const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let cursor = 0;
    const following: string[] = [];
    let pastTarget = false;
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      if (current.parentElement?.closest("button, [role=button]")) continue;
      const parts = current.nodeValue?.split("\n") ?? [];
      let partStart = 0;
      for (const part of parts) {
        const selected = current === node && partStart === start;
        partStart += part.length + 1;
        if (selected) {
          pastTarget = true;
          continue;
        }
        const token = part.trim();
        if (!token) continue;
        if (pastTarget) {
          following.push(token);
          continue;
        }
        const found = source.indexOf(token, cursor);
        if (found >= 0) cursor = found + token.length;
      }
    }
    match = source.indexOf(target, cursor);
    if (!pastTarget || match < 0) return null;
    let limit = source.length;
    for (const token of following.reverse()) {
      const found = source.lastIndexOf(token, limit - token.length);
      if (found >= 0) limit = found;
    }
    const latest = source.lastIndexOf(target, limit - target.length);
    if (latest < match || source.slice(match, latest).includes("\n")) return null;
  }
  return match;
}

function sourceLine(
  fullText: string,
  pieces: readonly MarkdownPiece[],
  node: Node,
  offset: number,
  end: boolean,
) {
  const row = node.parentElement?.closest<HTMLElement>("[data-markdown-find-row]");
  if (!row) return null;
  const index = Number(row.dataset.markdownFindRow);
  const piece = pieces[index];
  if (!piece) return null;
  const text = node.nodeValue;
  if (!text || node.parentElement?.closest("button, [role=button]")) return null;
  const point = Math.max(0, end ? offset - 1 : offset);
  const start = text.slice(0, point).lastIndexOf("\n") + 1;
  const target = text.slice(start).split("\n", 1)[0]!.trim();
  if (!target) return null;

  // Footnote sections render out of source order at the bottom, and their list items carry sourcepos.
  if (node.parentElement?.closest("section[data-footnotes]") && piece.source.length > 0) {
    const footnoteSource = maskMarkdownFrontmatter(piece.source).replace(/\r\n?/g, "\n");
    const footnoteMatch = findMatchInSource(footnoteSource, row, node, start, target);
    if (footnoteMatch !== null) {
      return (
        1 +
        countLineBreaks(fullText.slice(0, piece.start)) +
        countLineBreaks(footnoteSource.slice(0, footnoteMatch))
      );
    }
  }

  // Pieces without positioned nodes (code/links/lists/math) leave piece.source empty, so resolve
  // selections against the piece's bounded window in the full file.
  const normalizedFull = maskMarkdownFrontmatter(fullText).replace(/\r\n?/g, "\n");
  const [windowStart, windowEnd] = pieceSourceWindow(fullText, normalizedFull, pieces, index);
  const windowedMatch = findMatchInSource(
    normalizedFull.slice(windowStart, windowEnd),
    row,
    node,
    start,
    target,
  );
  if (windowedMatch !== null) {
    return 1 + countLineBreaks(normalizedFull.slice(0, windowStart + windowedMatch));
  }
  if (windowStart > 0 || windowEnd < normalizedFull.length) {
    const fullMatch = findMatchInSource(normalizedFull, row, node, start, target);
    if (fullMatch !== null) {
      return 1 + countLineBreaks(normalizedFull.slice(0, fullMatch));
    }
  }
  return null;
}

export function MarkdownSelectionActions({
  container,
  text,
  pieces,
  environmentId,
  projectId,
  onQuoteSelection,
}: {
  container: HTMLElement | null;
  text: string;
  pieces: readonly MarkdownPiece[];
  environmentId: EnvironmentId;
  projectId: ProjectId | undefined;
  onQuoteSelection: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [draft, setDraft] = useState<(ReadOnlySourceQuoteSelection & { id: string }) | null>(null);
  const resolveSelection = () => {
    const selection = container?.ownerDocument.getSelection();
    if (!container || !selection?.rangeCount || selection.isCollapsed) return null;
    const selected = selection.getRangeAt(0);
    if (!container.contains(selected.commonAncestorContainer)) return null;
    const placement = resolveVisibleSelectionPlacement(
      container.getBoundingClientRect(),
      Array.from(selected.getClientRects()),
    );
    if (!placement) return null;
    const startLine = sourceLine(
      text,
      pieces,
      selected.startContainer,
      selected.startOffset,
      false,
    );
    const endLine = sourceLine(text, pieces, selected.endContainer, selected.endOffset, true);
    if (startLine === null || endLine === null || endLine < startLine) return null;
    return { range: { startLine, endLine }, placement };
  };
  const capture = (range: FileLineSelectionRange) => {
    container?.ownerDocument.getSelection()?.removeAllRanges();
    return { ...range, contents: text };
  };
  const submit = (comment: string) => {
    if (!draft) return;
    onQuoteSelection({ ...draft, comment });
    setDraft(null);
  };
  const rangeLabel = draft ? formatFileCommentRange(draft.startLine, draft.endLine, messages) : "";
  return (
    <>
      <FileSelectionToolbar
        container={container}
        disabled={draft !== null}
        resolveSelection={resolveSelection}
        onQuote={(range) => onQuoteSelection(capture(range))}
        onComment={(range) => setDraft({ ...capture(range), id: nextFileCommentId() })}
      />
      {draft && (
        <div className="shrink-0 border-t border-border bg-primary/5">
          <div className="px-3 pt-2 font-mono text-xs text-muted-foreground">{rangeLabel}</div>
          <DiffCommentAnnotation
            kind="draft"
            text=""
            environmentId={environmentId}
            projectId={projectId}
            ownerKey={draft.id}
            rangeLabel={rangeLabel}
            onCancel={() => setDraft(null)}
            onComment={submit}
            secondaryAction={{
              label: gt({ context: "verb, quotes selected code into the prompt" })`Quote`,
              icon: <QuoteIcon className="size-3" aria-hidden="true" />,
              allowEmpty: true,
              onAction: submit,
            }}
          />
        </div>
      )}
    </>
  );
}
