import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent,
  type RefObject,
} from "react";

import type { ComposerImageAttachment } from "../../composerDraftStore";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import { useStableCallback } from "../../hooks/useStableCallback";
import { prepareImageForAttachment } from "../../lib/imageCompression";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn, randomUUID } from "../../lib/utils";
import {
  classifyComposerAttachmentFile,
  clipboardHtmlImageContent,
  clipboardImageNotReady,
  composerImageDedupKey,
  imagesToAttachBesidePastedText,
  normalizeComposerImageFileMimeType,
  readComposerImageBytes,
  rememberComposerImageSource,
  shouldHandleComposerAttachmentPaste,
} from "../chat/composerAttachmentFiles";
import {
  eventPathContainsSelector,
  TYPE_TO_FOCUS_EDITABLE_SELECTOR,
} from "../chat/composerFocusRedirect";
import { splitTransferredFiles } from "../chat/workspaceFileDrop";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

function revokePreviewUrl(url: string): void {
  if (url.startsWith("blob:")) {
    URL.revokeObjectURL(url);
  }
}

function collectClipboardFiles(clipboardData: DataTransfer): {
  readonly files: File[];
  readonly folders: File[];
  readonly unreadyImages: number;
} {
  const split = splitTransferredFiles(clipboardData);
  if (split.files.length === 0 && split.folders.length === 0 && clipboardData.files.length > 0) {
    return {
      files: Array.from(clipboardData.files),
      folders: [],
      unreadyImages: split.unreadyImages,
    };
  }
  return split;
}

function hasDragFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types ?? []).includes("Files");
}

async function prepareBotHandoffImageFiles(
  files: ReadonlyArray<File>,
  resolve: ReturnType<typeof useMessages>,
): Promise<{
  readonly preparedImages: ComposerImageAttachment[];
  readonly lastError: string | null;
}> {
  const preparedImages: ComposerImageAttachment[] = [];
  let lastError: string | null = null;
  for (const file of files) {
    const result = await prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
      resize: readResizeImageAttachments(),
    }).catch(() => ({ ok: false, reason: "unreadable" }) as const);
    if (!result.ok) {
      lastError =
        result.reason === "unreadable"
          ? resolve(msg`'${{ name: file.name }}' could not be read as an image.`)
          : resolve(msg`'${{ name: file.name }}' is too large to attach, even after compression.`);
      continue;
    }
    await readComposerImageBytes(result.file);
    rememberComposerImageSource(file, result.file);
    preparedImages.push({
      type: "image",
      id: randomUUID(),
      name: result.file.name || "image",
      mimeType: result.file.type,
      sizeBytes: result.file.size,
      previewUrl: URL.createObjectURL(result.file),
      file: result.file,
    });
  }
  return { preparedImages, lastError };
}

export interface BotHandoffImagesController {
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly preparingCount: number;
  readonly isDragOver: boolean;
  readonly removeImage: (id: string) => void;
  /** Transfers image ownership to the caller (e.g. `queueBotHandoff`) without revoking blob URLs. */
  readonly takeImages: () => ComposerImageAttachment[];
  readonly handlePaste: (event: ReactClipboardEvent<HTMLElement>) => void;
  readonly dragHandlers: {
    readonly onDragEnter: (event: DragEvent<HTMLElement>) => void;
    readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
    readonly onDragLeave: (event: DragEvent<HTMLElement>) => void;
    readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  };
}

export function useBotHandoffImages(options?: {
  readonly enableWindowPaste?: boolean;
  readonly focusInputRef?: RefObject<HTMLInputElement | HTMLTextAreaElement | null> | undefined;
}): BotHandoffImagesController {
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const [images, setImages] = useState<ComposerImageAttachment[]>([]);
  const [preparingCount, setPreparingCount] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);

  const imagesRef = useRef<ComposerImageAttachment[]>([]);
  const preparingCountRef = useRef(0);
  const mountedRef = useRef(true);
  const dragDepthRef = useRef(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revokes staged blob URLs if unmounted without handing them off
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const image of imagesRef.current) {
        revokePreviewUrl(image.previewUrl);
      }
      imagesRef.current = [];
    };
  }, []);

  const addFiles = (rawFiles: ReadonlyArray<File>) => {
    if (rawFiles.length === 0) return;
    const accepted: File[] = [];
    let unsupportedName: string | null = null;
    for (const rawFile of rawFiles) {
      const normalized = normalizeComposerImageFileMimeType(rawFile);
      const kind = classifyComposerAttachmentFile(normalized);
      if (kind === "image") {
        accepted.push(normalized);
      } else {
        unsupportedName = rawFile.name || "file";
      }
    }
    if (unsupportedName !== null && accepted.length === 0) {
      toastManager.add({
        type: "error",
        title: m(msg`Only image attachments are supported here`),
        description: unsupportedName,
      });
      return;
    }
    if (unsupportedName !== null) {
      toastManager.add({
        type: "warning",
        title: m(msg`Skipped non-image attachment`),
        description: unsupportedName,
      });
    }
    const availableSlots = Math.max(
      0,
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS - imagesRef.current.length - preparingCountRef.current,
    );
    if (availableSlots === 0) {
      toastManager.add({
        type: "error",
        title: m(
          msg`You can attach up to ${{ count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} images per message.`,
        ),
      });
      return;
    }
    const toProcess = accepted.slice(0, availableSlots);
    if (accepted.length > availableSlots) {
      toastManager.add({
        type: "warning",
        title: m(
          msg`You can attach up to ${{ count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} images per message.`,
        ),
      });
    }

    preparingCountRef.current += toProcess.length;
    setPreparingCount(preparingCountRef.current);

    void prepareBotHandoffImageFiles(toProcess, m).then(({ preparedImages, lastError }) => {
      preparingCountRef.current = Math.max(0, preparingCountRef.current - toProcess.length);
      if (!mountedRef.current) {
        for (const image of preparedImages) revokePreviewUrl(image.previewUrl);
        return;
      }
      setPreparingCount(preparingCountRef.current);

      if (preparedImages.length > 0) {
        const existingKeys = new Set(
          imagesRef.current.map((image) => composerImageDedupKey(image)),
        );
        const nextAdded: ComposerImageAttachment[] = [];
        for (const image of preparedImages) {
          const dedupKey = composerImageDedupKey(image);
          if (
            existingKeys.has(dedupKey) ||
            imagesRef.current.length + nextAdded.length >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS
          ) {
            revokePreviewUrl(image.previewUrl);
            continue;
          }
          existingKeys.add(dedupKey);
          nextAdded.push(image);
        }
        if (nextAdded.length > 0) {
          const merged = [...imagesRef.current, ...nextAdded];
          imagesRef.current = merged;
          setImages(merged);
        }
      }

      if (lastError !== null) {
        toastManager.add({
          type: "error",
          title: m(msg`Could not attach image`),
          description: lastError,
        });
      }
    });
  };

  const removeImage = (id: string) => {
    const target = imagesRef.current.find((image) => image.id === id);
    if (target) revokePreviewUrl(target.previewUrl);
    const next = imagesRef.current.filter((image) => image.id !== id);
    imagesRef.current = next;
    setImages(next);
  };

  const takeImages = (): ComposerImageAttachment[] => {
    const taken = imagesRef.current;
    imagesRef.current = [];
    setImages([]);
    return taken;
  };

  const processClipboardPaste = (
    clipboardData: DataTransfer | null,
    preventDefault: () => void,
    focusOnAttach: boolean,
  ) => {
    if (!clipboardData) return;
    const { files, folders, unreadyImages } = collectClipboardFiles(clipboardData);
    const types = Array.from(clipboardData.types ?? []);
    if (
      clipboardImageNotReady({
        types,
        files,
        folders,
        unreadyImages,
      })
    ) {
      preventDefault();
      toastManager.add({
        type: "info",
        title: m(msg`Image is still syncing from clipboard. Try pasting again.`),
      });
      return;
    }
    if (files.length === 0) return;

    const plainText = clipboardData.getData("text/plain");
    const html = clipboardData.getData("text/html");
    const htmlImageKind = clipboardHtmlImageContent(html);

    if (
      shouldHandleComposerAttachmentPaste({
        files,
        plainText,
        htmlIsOnlyImage: htmlImageKind === "only-image",
      })
    ) {
      preventDefault();
      addFiles(files);
      if (focusOnAttach) options?.focusInputRef?.current?.focus();
      return;
    }

    const besideText = imagesToAttachBesidePastedText({
      files,
      plainText,
      htmlHasImageAndText: htmlImageKind === "image-and-text",
    });
    if (besideText.length > 0) {
      addFiles(besideText);
      if (focusOnAttach) options?.focusInputRef?.current?.focus();
    }
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLElement>) => {
    processClipboardPaste(event.clipboardData, () => event.preventDefault(), false);
  };

  const handleWindowPaste = useStableCallback((event: globalThis.ClipboardEvent) => {
    if (event.defaultPrevented) return;
    if (eventPathContainsSelector(event, TYPE_TO_FOCUS_EDITABLE_SELECTOR)) return;
    processClipboardPaste(event.clipboardData, () => event.preventDefault(), true);
  });

  const enableWindowPaste = options?.enableWindowPaste === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures image paste anywhere in the Bot panel when focus leaves the text input
  useEffect(() => {
    if (!enableWindowPaste) return;
    ownerWindow.addEventListener("paste", handleWindowPaste);
    return () => ownerWindow.removeEventListener("paste", handleWindowPaste);
  }, [enableWindowPaste, handleWindowPaste, ownerWindow]);

  const dragHandlers = {
    onDragEnter: (event: DragEvent<HTMLElement>) => {
      if (!hasDragFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setIsDragOver(true);
    },
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!hasDragFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (event: DragEvent<HTMLElement>) => {
      if (!hasDragFiles(event.dataTransfer)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setIsDragOver(false);
      }
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      if (!hasDragFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      const dropped = Array.from(event.dataTransfer.files ?? []);
      if (dropped.length > 0) {
        addFiles(dropped);
      }
    },
  };

  return {
    images,
    preparingCount,
    isDragOver,
    removeImage,
    takeImages,
    handlePaste,
    dragHandlers,
  };
}

export function BotHandoffImageStrip({
  images,
  preparingCount,
  onRemove,
  disabled = false,
  className,
}: {
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly preparingCount: number;
  readonly onRemove: (id: string) => void;
  readonly disabled?: boolean;
  readonly className?: string;
}) {
  const gt = useGT();
  if (images.length === 0 && preparingCount === 0) return null;

  return (
    <div data-bot-handoff-images="" className={cn("flex flex-wrap items-center gap-2", className)}>
      {images.map((image) => (
        <div
          key={image.id}
          className="group/bot-image relative size-12 shrink-0 overflow-hidden rounded-lg border border-border/90 bg-muted/40"
        >
          <img src={image.previewUrl} alt={image.name} className="size-full object-cover" />
          <button
            type="button"
            aria-label={gt`Remove ${{ name: image.name }}`}
            disabled={disabled}
            onClick={() => onRemove(image.id)}
            className="absolute top-0.5 right-0.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-full bg-background/85 text-foreground opacity-0 shadow-2xs ring-1 ring-inset ring-border/70 transition-opacity outline-none hover:bg-background focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/bot-image:opacity-100 pointer-coarse:opacity-100"
          >
            <XIcon aria-hidden strokeWidth={1.75} className="size-2.5" />
          </button>
        </div>
      ))}
      {Array.from({ length: preparingCount }, (_, index) => (
        <div
          key={`preparing-${index}`}
          aria-label={gt`Preparing image`}
          className="flex size-12 shrink-0 items-center justify-center rounded-lg bg-muted/40 ring-1 ring-inset ring-border/75"
        >
          <Spinner size="xs" />
        </div>
      ))}
    </div>
  );
}
