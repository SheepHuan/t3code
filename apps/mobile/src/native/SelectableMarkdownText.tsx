import { Platform } from "react-native";
import { useState } from "react";
import { useGT } from "gt-react-native";
import type { AssistantCitation } from "@t3tools/contracts";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { AssistantCitationSheet } from "../components/AssistantCitationSheet";
import { InlineMarkdownTable, MarkdownTableSheet } from "../components/MarkdownTableSheet";
import { copyTextWithHaptic } from "../lib/copyTextWithHaptic";
import type { SelectableMarkdownTextProps } from "./SelectableMarkdownText.types";

import { MobileEnrichedMarkdownText, type ParsedMarkdownTable } from "./EnrichedMarkdownText";
import { themeColorWithAlpha } from "../lib/mobileTheme";
import { useUniwindTheme } from "../lib/useUniwindTheme";

export type {
  MarkdownFileContextMenu,
  MarkdownFileContextMenuAction,
  MarkdownImageRenderer,
  MarkdownImageRequest,
  MarkdownImageSourceResolver,
  MarkdownLinkCustomization,
  NativeMarkdownTextStyle,
  SelectableMarkdownSkill,
} from "./SelectableMarkdownText.types";

export function SelectableMarkdownText(props: SelectableMarkdownTextProps) {
  const [citation, setCitation] = useState<AssistantCitation | null>(null);
  const [expandedTable, setExpandedTable] = useState<ParsedMarkdownTable | null>(null);
  const gt = useGT();
  const hasCitations = props.markdown.includes("t3-citation:");
  const theme = useUniwindTheme();
  const selectionColor = themeColorWithAlpha(theme["--color-focus"], 0.32);
  const selectionHandleColor = theme["--color-focus"];
  const textStyle =
    Platform.OS === "android"
      ? { selectionColor, selectionHandleColor, ...props.textStyle }
      : props.textStyle;
  const resolvedLinkPress = hasCitations
    ? (href: string) => {
        const quote = parseAssistantCitationHref(href);
        if (quote) setCitation(quote);
        else props.onLinkPress?.(href);
      }
    : props.onLinkPress;
  return (
    <>
      <MobileEnrichedMarkdownText
        {...props}
        textStyle={textStyle}
        onLinkPress={resolvedLinkPress}
        renderTable={(table, tableLinkPress) => (
          <InlineMarkdownTable
            table={table}
            textStyle={textStyle}
            onLinkPress={tableLinkPress}
            onExpand={setExpandedTable}
          />
        )}
        fileContextMenu={
          hasCitations
            ? (href) =>
                parseAssistantCitationHref(href)
                  ? {
                      title: gt`Assistant quote`,
                      actions: [
                        { id: "open-quote", title: gt`Open quote` },
                        { id: "copy-quote", title: gt`Copy quote` },
                      ],
                    }
                  : props.fileContextMenu?.(href)
            : props.fileContextMenu
        }
        onFileContextMenuAction={
          hasCitations
            ? (href, actionId) => {
                const quote = parseAssistantCitationHref(href);
                if (quote) {
                  if (actionId === "open-quote") setCitation(quote);
                  else if (actionId === "copy-quote") copyTextWithHaptic(quote.text);
                } else props.onFileContextMenuAction?.(href, actionId);
              }
            : props.onFileContextMenuAction
        }
      />
      {citation ? (
        <AssistantCitationSheet citation={citation} onClose={() => setCitation(null)} />
      ) : null}
      {expandedTable ? (
        <MarkdownTableSheet
          table={expandedTable}
          textStyle={textStyle}
          onLinkPress={resolvedLinkPress}
          onClose={() => setExpandedTable(null)}
        />
      ) : null}
    </>
  );
}
