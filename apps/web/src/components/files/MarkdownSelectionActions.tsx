import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { useGT, useMessages } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useState } from "react";

import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { formatFileCommentRange, nextFileCommentId } from "./fileCommentAnnotations";
import {
  FileSelectionToolbar,
  type FileLineSelectionRange,
  resolveVisibleSelectionPlacement,
} from "./FileSelectionToolbar";
import { markdownRenderedFootnoteLines } from "~/markdown/wordsHast";
import { useClientSettings } from "~/hooks/useSettings";
import { countLineBreaks } from "./fullFileText";
import type { MarkdownPiece } from "./markdownPieces";
import { visibleFootnoteSource, visibleMarkdownSource } from "./markdownSelectionSource";
import type { ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";

function findMatchInSource(
  source: string,
  root: HTMLElement,
  node: Node,
  start: number,
  target: string,
  skipFootnotes: boolean,
): number | null {
  if (!source.includes(target)) return null;
  // Always bound the match by surrounding rendered text so HTML entities or repeated prose
  // cannot snap to an identical literal match elsewhere in the piece.
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let cursor = 0;
  const following: string[] = [];
  let pastTarget = false;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current.parentElement?.closest("button, [role=button]")) continue;
    if (skipFootnotes && current.parentElement?.closest("section[data-footnotes]")) continue;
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
  const match = source.indexOf(target, cursor);
  if (!pastTarget || match < 0) return null;
  let limit = source.length;
  for (const token of following.reverse()) {
    const found = source.lastIndexOf(token, limit - token.length);
    if (found >= cursor) limit = found;
  }
  const latest = source.lastIndexOf(target, limit - target.length);
  if (latest < match || source.slice(match, latest).includes("\n")) return null;
  return match;
}

function sourceLine(
  fullText: string,
  pieces: readonly MarkdownPiece[],
  node: Node,
  offset: number,
  end: boolean,
  math: boolean,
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

  // Footnote sections render in citation order (including nested citations) and simple items
  // carry no data-sourcepos. Resolve each rendered <li> to its exact winning definition line via Words.
  const footnoteSection = node.parentElement?.closest<HTMLElement>("section[data-footnotes]");
  if (footnoteSection) {
    const footnoteItems = Array.from(
      footnoteSection.querySelectorAll<HTMLElement>(":scope > ol > li"),
    );
    const itemIndex = footnoteItems.findIndex((item) => item.contains(node));
    if (itemIndex < 0) return null;
    const maskedFull = maskMarkdownFrontmatter(fullText);
    const footnoteLines = markdownRenderedFootnoteLines(maskedFull, math);
    if (footnoteLines === null || footnoteLines.length !== footnoteItems.length) return null;
    const defStartLine = footnoteLines[itemIndex];
    if (defStartLine === undefined || defStartLine === null) return null;
    const footnoteSource = visibleFootnoteSource(maskedFull, defStartLine);
    if (footnoteSource === null) return null;
    const match = findMatchInSource(
      footnoteSource,
      footnoteItems[itemIndex]!,
      node,
      start,
      target,
      false,
    );
    return match === null
      ? null
      : 1 + defStartLine + countLineBreaks(footnoteSource.slice(0, match));
  }

  const maskedFull = maskMarkdownFrontmatter(fullText);
  if (pieces.length === 1) {
    const bodySource = visibleMarkdownSource(maskedFull);
    const match = findMatchInSource(bodySource, row, node, start, target, true);
    return match === null ? null : 1 + countLineBreaks(bodySource.slice(0, match));
  }

  // Multi-piece files only resolve within a piece's own sourcepos range, refusing unpositioned
  // prose rather than risking a cross-piece line mismatch or eager parsing of neighbor pieces.
  if (piece.source.length === 0) return null;
  const pieceSource = visibleMarkdownSource(piece.source, maskedFull);
  const match = findMatchInSource(pieceSource, row, node, start, target, true);
  return match === null
    ? null
    : 1 +
        countLineBreaks(fullText.slice(0, piece.start)) +
        countLineBreaks(pieceSource.slice(0, match));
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
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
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
      math,
    );
    const endLine = sourceLine(text, pieces, selected.endContainer, selected.endOffset, true, math);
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
