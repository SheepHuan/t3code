import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type ChatImageAttachment,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult } from "effect/reactivity";
import { Image } from "expo-image";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import {
  prepareTurnAttachments,
  releasePendingAttachmentUploads,
  uploadComposerAttachment,
  type UploadedMobileAttachment,
} from "../../lib/attachmentUpload";
import { cn } from "../../lib/cn";
import {
  pickComposerImages,
  removePersistedComposerAttachmentFile,
  type DraftComposerImageAttachment,
} from "../../lib/composerImages";
import { uuidv4 } from "../../lib/uuid";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { requirementProjectKey, splitPersonalTodoInput } from "./requirementFilters";

export interface TodoQuickComposerProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly title: string;
}

function isUploadedImageAttachment(
  attachment: UploadedMobileAttachment,
): attachment is ChatImageAttachment {
  return attachment.type === "image" && "id" in attachment;
}

export function RequirementTodoQuickComposer({
  projects,
  defaultProjectKey,
  environmentLabel,
  multiEnvironment,
  onCreated,
}: {
  readonly projects: ReadonlyArray<TodoQuickComposerProject>;
  readonly defaultProjectKey?: string | undefined;
  readonly environmentLabel: (id: EnvironmentId) => string;
  readonly multiEnvironment: boolean;
  readonly onCreated: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const mutateWorkItem = useAtomCommand(serverEnvironment.mutateWorkItem, {
    reportFailure: false,
  });

  const [selectedProjectKey, setSelectedProjectKey] = useState<string>(
    () => defaultProjectKey ?? (projects[0] ? requirementProjectKey(projects[0]) : ""),
  );
  const [text, setText] = useState("");
  const [images, setImages] = useState<ReadonlyArray<DraftComposerImageAttachment>>([]);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);

  const imagesRef = useRef(images);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks staged photo files so unmount cleans up unsubmitted local copies
  useEffect(() => {
    imagesRef.current = images;
  }, [images]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- deletes abandoned local photo copies when the composer unmounts
  useEffect(
    () => () => {
      for (const image of imagesRef.current) {
        if (image.fileUri) void removePersistedComposerAttachmentFile(image.fileUri);
      }
    },
    [],
  );

  const selectedProject =
    projects.find((project) => requirementProjectKey(project) === selectedProjectKey) ??
    projects.find((project) => requirementProjectKey(project) === defaultProjectKey) ??
    projects[0] ??
    null;

  const selectedConfig = useEnvironmentServerConfig(selectedProject?.environmentId ?? null);
  const supportsImages = selectedConfig?.workItemImages === true;

  if (selectedProject === null) return null;

  const canAdd = !busy && !picking && (text.trim().length > 0 || images.length > 0);
  const canPickMoreImages =
    supportsImages && !busy && !picking && images.length < PROVIDER_SEND_TURN_MAX_ATTACHMENTS;

  const handlePickImages = async () => {
    if (!canPickMoreImages) return;
    setPicking(true);
    const result = await settlePromise(() => pickComposerImages({ existingCount: images.length }));
    setPicking(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not attach image`,
        errorDisplayMessage(cause, m) ?? m(msg("Could not open the photo library.")),
      );
      return;
    }
    if (result.value.images.length > 0) {
      setImages((current) => [...current, ...result.value.images]);
    }
    if (result.value.error) {
      Dialog.alert(gt`Could not attach image`, result.value.error);
    }
  };

  const handleRemoveImage = (target: DraftComposerImageAttachment) => {
    if (busy) return;
    setImages((current) => current.filter((image) => image.id !== target.id));
    if (target.fileUri) {
      void removePersistedComposerAttachmentFile(target.fileUri);
    }
  };

  const handleSubmit = async () => {
    if (!canAdd) return;
    if (images.length > 0 && !supportsImages) {
      Dialog.alert(gt`Could not create todo`, gt`This environment does not support todo images.`);
      return;
    }

    const { title, description } = splitPersonalTodoInput(text, gt`Image todo`);
    const targetEnvironmentId = selectedProject.environmentId;
    const stagedImages = images;
    setBusy(true);

    let uploadedImages: ReadonlyArray<ChatImageAttachment> = [];
    let pendingAttachmentIds: ReadonlyArray<string> = [];

    if (stagedImages.length > 0) {
      const prepared = await settlePromise(() =>
        Effect.runPromise(
          prepareTurnAttachments({
            environmentId: targetEnvironmentId,
            attachments: stagedImages,
            supportsImageUploads: true,
            uploadAttachment: (attachment) =>
              uploadComposerAttachment(targetEnvironmentId, attachment),
          }),
        ),
      );
      if (AsyncResult.isFailure(prepared)) {
        setBusy(false);
        const cause = squashAtomCommandFailure(prepared);
        Dialog.alert(
          gt`Could not upload images`,
          errorDisplayMessage(cause, m) ?? gt`Could not upload the images. Try again.`,
        );
        return;
      }
      if (prepared.value.status !== "ready") {
        setBusy(false);
        return;
      }
      pendingAttachmentIds = prepared.value.pendingAttachmentIds;
      const validImages = prepared.value.attachments.filter(isUploadedImageAttachment);
      if (validImages.length !== stagedImages.length) {
        if (pendingAttachmentIds.length > 0) {
          void releasePendingAttachmentUploads(targetEnvironmentId, pendingAttachmentIds).catch(
            () => {},
          );
        }
        setBusy(false);
        Dialog.alert(gt`Could not upload images`, gt`Could not upload the images. Try again.`);
        return;
      }
      uploadedImages = validImages;
    }

    const response = await mutateWorkItem({
      environmentId: targetEnvironmentId,
      input: {
        type: "create",
        commandId: CommandId.make(uuidv4()),
        projectId: selectedProject.id,
        title,
        description,
        ...(uploadedImages.length > 0 ? { images: [...uploadedImages] } : {}),
        constraints: [],
        acceptanceCriteria: [],
        priority: "P2",
        sources: [],
      },
    });

    if (response._tag === "Success") {
      setText("");
      setImages([]);
      setBusy(false);
      for (const image of stagedImages) {
        if (image.fileUri) void removePersistedComposerAttachmentFile(image.fileUri);
      }
      onCreated();
      return;
    }

    if (pendingAttachmentIds.length > 0) {
      void releasePendingAttachmentUploads(targetEnvironmentId, pendingAttachmentIds).catch(
        () => {},
      );
    }
    setBusy(false);
    if (!isAtomCommandInterrupted(response)) {
      Dialog.alert(
        gt`Could not create todo`,
        errorDisplayMessage(squashAtomCommandFailure(response), m) ?? gt`Try again.`,
      );
    }
  };

  const activeKey = requirementProjectKey(selectedProject);

  return (
    <View className="gap-1.5 rounded-xl border border-dashed border-input-border bg-subtle/50 px-3 pt-2.5 pb-1">
      <AppTextInput
        accessibilityLabel={gt`Add a personal todo`}
        placeholder={
          supportsImages
            ? gt`Add a personal todo… First line is the title`
            : gt`Add a personal todo…`
        }
        value={text}
        onChangeText={setText}
        multiline
        maxLength={16000}
        editable={!busy}
        textAlignVertical="top"
        style={{ minHeight: 48 }}
        className="min-h-[48px] rounded-none border-0 bg-transparent px-0 py-0 text-sm leading-5 text-foreground"
      />

      {images.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, paddingTop: 2 }}
        >
          {images.map((image) => (
            <View
              key={image.id}
              className="relative size-16 overflow-hidden rounded-lg border border-border-subtle bg-screen"
            >
              <Image
                source={{ uri: image.previewUri }}
                style={{ width: "100%", height: "100%" }}
                contentFit="cover"
                accessibilityLabel={image.name}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Remove ${{ name: image.name }}`}
                disabled={busy}
                hitSlop={6}
                onPress={() => handleRemoveImage(image)}
                className="absolute right-1 top-1 size-5 items-center justify-center rounded-full bg-foreground/80 active:opacity-75"
              >
                <SymbolView
                  name="xmark"
                  size={10}
                  tintColorClassName="accent-screen"
                  type="monochrome"
                />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      ) : null}

      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
          {projects.length > 1 ? (
            <Menu
              title={gt`Project`}
              actions={projects.map((project) => {
                const key = requirementProjectKey(project);
                return {
                  id: key,
                  title: multiEnvironment
                    ? `${environmentLabel(project.environmentId)} · ${project.title}`
                    : project.title,
                  state: key === activeKey ? "on" : "off",
                  attributes: { disabled: busy },
                };
              })}
              onPressAction={({ nativeEvent }) => setSelectedProjectKey(nativeEvent.event)}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Todo project: ${{ project: selectedProject.title }}`}
                disabled={busy}
                className="min-h-[44px] justify-center android:min-h-[48px]"
              >
                <View className="h-8 max-w-44 flex-row items-center gap-1.5 rounded-lg border border-border-subtle bg-screen px-2.5">
                  <SymbolView
                    name="folder"
                    size={13}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <Text numberOfLines={1} className="min-w-0 shrink text-xs text-foreground">
                    {selectedProject.title}
                  </Text>
                  <SymbolView
                    name="chevron.down"
                    size={10}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                </View>
              </Pressable>
            </Menu>
          ) : (
            <View className="h-8 max-w-44 flex-row items-center gap-1.5 rounded-lg border border-border-subtle bg-screen px-2.5">
              <SymbolView
                name="folder"
                size={13}
                tintColorClassName="accent-foreground-muted"
                type="monochrome"
              />
              <Text numberOfLines={1} className="min-w-0 shrink text-xs text-foreground-muted">
                {selectedProject.title}
              </Text>
            </View>
          )}

          {supportsImages ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Attach images`}
              disabled={!canPickMoreImages}
              onPress={() => void handlePickImages()}
              className="min-h-[44px] min-w-[44px] justify-center android:min-h-[48px] android:min-w-[48px]"
            >
              <View
                className={cn(
                  "h-8 flex-row items-center justify-center gap-1 rounded-lg border border-border-subtle bg-screen px-2.5",
                  canPickMoreImages ? "active:bg-subtle" : "opacity-50",
                )}
              >
                {picking ? (
                  <AppActivityIndicator size="small" colorClassName="accent-foreground-muted" />
                ) : (
                  <SymbolView
                    name="photo"
                    size={15}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                )}
                {images.length > 0 ? (
                  <Text className="text-xs font-t3-medium text-foreground-muted tabular-nums">
                    {images.length}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Add todo`}
          accessibilityState={{ disabled: !canAdd, busy }}
          disabled={!canAdd}
          onPress={() => void handleSubmit()}
          className="min-h-[44px] min-w-[48px] justify-center android:min-h-[48px]"
        >
          <View
            className={cn(
              "h-8 flex-row items-center justify-center gap-1.5 rounded-lg px-3",
              canAdd ? "bg-foreground" : "bg-foreground/10",
            )}
          >
            {busy ? (
              <AppActivityIndicator size="small" colorClassName="accent-screen" />
            ) : (
              <SymbolView
                name="plus"
                size={13}
                tintColorClassName={canAdd ? "accent-screen" : "accent-foreground-muted"}
                type="monochrome"
              />
            )}
            <Text
              className={cn(
                "text-xs font-t3-semibold",
                canAdd ? "text-screen" : "text-foreground-muted",
              )}
            >
              {gt`Add`}
            </Text>
          </View>
        </Pressable>
      </View>
    </View>
  );
}
