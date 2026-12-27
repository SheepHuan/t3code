import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_MEMORY_SUMMARY_MAX_CHARS,
  type BotMemoryItem,
  type BotMemoryKind,
  type BotMemoryListResult,
  type BotMemoryScopeKind,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { KeyboardSheetBody } from "../../components/ui/KeyboardSheetBody";
import { Sheet } from "../../components/ui/Sheet";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

type ScopeFilter = "all" | BotMemoryScopeKind;

function isStructuredMemoryList(value: unknown): value is BotMemoryListResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "items" in value &&
    Array.isArray((value as { readonly items?: unknown }).items) &&
    "scopeCounts" in value
  );
}

export function BotMemorySheet(props: {
  readonly environmentId: EnvironmentId;
  readonly botCustomInstructions: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const structuredQuery = useEnvironmentQuery(
    typeof serverEnvironment.botMemoryList === "function"
      ? serverEnvironment.botMemoryList({
          environmentId: props.environmentId,
          input: { includeInactive: true, limit: 100 },
        })
      : null,
  );
  const memoryQuery = useEnvironmentQuery(
    serverEnvironment.botMemory({ environmentId: props.environmentId, input: {} }),
  );
  const canUpdateMemory = useAtomValue(
    serverEnvironment.botMemoryUpdate.permissionAtom(props.environmentId),
  );
  const canMutateMemory = useAtomValue(
    (serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate).permissionAtom(
      props.environmentId,
    ),
  );
  const canUpdateInstructions = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const updateMemory = useAtomCommand(serverEnvironment.botMemoryUpdate, {
    reportFailure: false,
  });
  const mutateMemory = useAtomCommand(
    serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate,
    {
      reportFailure: false,
    },
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });

  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [newSummary, setNewSummary] = useState("");
  const [newScopeKind, setNewScopeKind] = useState<"global" | "env">("global");
  const [newKind, setNewKind] = useState<BotMemoryKind>("preference");
  const [memoryDraft, setMemoryDraft] = useState<string | null>(null);
  const [instructionsDraft, setInstructionsDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [dreaming, setDreaming] = useState(false);
  const [reindexing, setReindexing] = useState(false);

  const structuredData = isStructuredMemoryList(structuredQuery.data) ? structuredQuery.data : null;
  const hasStructured = structuredData !== null && serverEnvironment.botMemoryMutate !== undefined;
  const embeddingStatus = structuredData?.embeddingStatus;
  const showEmbeddingStatus =
    hasStructured && embeddingStatus !== undefined && embeddingStatus.mode !== "off";
  const structuredItems = structuredData?.items ?? [];
  const filteredItems =
    scopeFilter === "all"
      ? structuredItems
      : structuredItems.filter((item) => item.scopeKind === scopeFilter);

  const memory = memoryQuery.data;
  const memoryText = memoryDraft ?? memory?.content ?? "";
  const memoryDirty = memoryDraft !== null && memoryDraft !== (memory?.content ?? "");
  const instructionsText = instructionsDraft ?? props.botCustomInstructions;
  const instructionsDirty =
    instructionsDraft !== null && instructionsDraft !== props.botCustomInstructions;

  const fail = (title: string, error: unknown) => {
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("An error occurred.")));
  };

  const addStructuredMemory = async () => {
    const trimmed = newSummary.trim();
    if (!hasStructured || !canMutateMemory || saving || trimmed.length === 0) return;
    setSaving(true);
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: {
        action: "create",
        scopeKind: newScopeKind,
        scopeKey: newScopeKind === "env" ? "local" : "global",
        kind: newKind,
        summary: trimmed.slice(0, BOT_MEMORY_SUMMARY_MAX_CHARS),
        trust: "user_explicit",
      } as never,
    });
    setSaving(false);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        fail(gt`Could not save memory`, squashAtomCommandFailure(result));
      }
      return;
    }
    setNewSummary("");
  };

  const togglePin = async (item: BotMemoryItem) => {
    if (!hasStructured || !canMutateMemory || saving) return;
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "update", id: item.id, pinned: !item.pinned } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      fail(gt`Could not save memory`, squashAtomCommandFailure(result));
    }
  };

  const togglePause = async (item: BotMemoryItem) => {
    if (!hasStructured || !canMutateMemory || saving) return;
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: {
        action: "update",
        id: item.id,
        status: item.status === "paused" ? "active" : "paused",
      } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      fail(gt`Could not save memory`, squashAtomCommandFailure(result));
    }
  };

  const deleteItem = async (item: BotMemoryItem) => {
    if (!hasStructured || !canMutateMemory || saving) return;
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "delete", id: item.id } as never,
    });
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      fail(gt`Could not save memory`, squashAtomCommandFailure(result));
    }
  };

  const runDream = async () => {
    if (!hasStructured || !canMutateMemory || dreaming) return;
    setDreaming(true);
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "dream", force: true } as never,
    });
    setDreaming(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      fail(gt`Could not consolidate memory`, squashAtomCommandFailure(result));
    }
  };

  const runReindex = async () => {
    if (!hasStructured || !canMutateMemory || reindexing) return;
    setReindexing(true);
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "reindex", force: false } as never,
    });
    setReindexing(false);
    if (result._tag === "Success") {
      structuredQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      fail(gt`Could not reindex memory`, squashAtomCommandFailure(result));
    }
  };

  const save = async () => {
    if (saving) return;
    if (memoryDirty && !canUpdateMemory) return;
    if (instructionsDirty && !canUpdateInstructions) return;
    setSaving(true);
    if (memoryDirty) {
      const result = await updateMemory({
        environmentId: props.environmentId,
        input: {
          mode: "replace",
          content: memoryText,
          ...(memory?.revision === undefined ? {} : { expectedRevision: memory.revision }),
        },
      });
      if (result._tag !== "Success") {
        setSaving(false);
        if (!isAtomCommandInterrupted(result)) {
          fail(gt`Could not save memory`, squashAtomCommandFailure(result));
        }
        return;
      }
      setMemoryDraft(null);
    }
    if (instructionsDirty) {
      const result = await updateSettings({
        environmentId: props.environmentId,
        input: { patch: { botCustomInstructions: instructionsText } },
      });
      if (result._tag !== "Success") {
        setSaving(false);
        if (!isAtomCommandInterrupted(result)) {
          fail(gt`Could not save instructions`, squashAtomCommandFailure(result));
        }
        return;
      }
      setInstructionsDraft(null);
    }
    setSaving(false);
    if (memoryDirty || instructionsDirty) props.onClose();
  };

  const scopeFilters: ReadonlyArray<{ readonly id: ScopeFilter; readonly label: string }> = [
    { id: "all", label: gt({ context: "bot memory filter" })`All` },
    { id: "global", label: gt({ context: "bot memory scope" })`Global` },
    { id: "repo", label: gt({ context: "bot memory scope" })`Project` },
    { id: "tag", label: gt({ context: "bot memory scope" })`Tag` },
    { id: "env", label: gt({ context: "bot memory scope" })`Local` },
  ];

  const kindLabel = (kind: BotMemoryKind) => {
    switch (kind) {
      case "preference":
        return gt({ context: "bot memory kind" })`Preference`;
      case "fact":
        return gt({ context: "bot memory kind" })`Fact`;
      case "lesson":
        return gt({ context: "bot memory kind" })`Lesson`;
      case "episode":
        return gt({ context: "bot memory kind" })`Episode`;
    }
  };

  return (
    <Sheet title={gt`Memory & instructions`} onClose={props.onClose} expanded>
      <KeyboardSheetBody
        toolbar={
          <>
            <Button
              label={gt`Close`}
              size="inline"
              tone="secondary"
              disabled={saving}
              onPress={props.onClose}
            />
            <Button
              label={gt`Save`}
              size="inline"
              tone="primary"
              loading={saving}
              disabled={
                saving ||
                (!memoryDirty && !instructionsDirty) ||
                (memoryDirty && !canUpdateMemory) ||
                (instructionsDirty && !canUpdateInstructions)
              }
              onPress={() => void save()}
            />
          </>
        }
      >
        <ScrollView
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingTop: 4, paddingBottom: 24, gap: 20 }}
        >
          {hasStructured ? (
            <View className="gap-3">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-sm font-t3-semibold text-foreground">
                  {gt`Scoped memories`}
                </Text>
                {canMutateMemory && structuredItems.length > 0 ? (
                  <Button
                    label={gt`Consolidate`}
                    size="inline"
                    tone="text"
                    loading={dreaming}
                    disabled={dreaming || saving}
                    onPress={() => void runDream()}
                  />
                ) : null}
              </View>

              <View className="flex-row flex-wrap gap-1.5">
                {scopeFilters.map((filter) => {
                  const active = scopeFilter === filter.id;
                  return (
                    <Pressable
                      key={filter.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => setScopeFilter(filter.id)}
                      className={
                        active
                          ? "rounded-lg bg-foreground/12 px-2.5 py-1"
                          : "rounded-lg px-2.5 py-1"
                      }
                    >
                      <Text
                        className={
                          active
                            ? "text-xs font-t3-medium text-foreground"
                            : "text-xs text-foreground-muted"
                        }
                      >
                        {filter.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {showEmbeddingStatus ? (
                <View className="flex-row items-center justify-between gap-2 rounded-lg border border-border/60 bg-surface px-2.5 py-1.5">
                  <Text className="flex-1 text-xs text-foreground-muted">
                    {embeddingStatus.state === "downloading"
                      ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Downloading…`
                      : embeddingStatus.state === "indexing"
                        ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Indexing…`
                        : embeddingStatus.state === "ready"
                          ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Ready`
                          : embeddingStatus.state === "error"
                            ? embeddingStatus.lastError
                              ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Error: ${{ error: embeddingStatus.lastError }}`
                              : gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Error`
                            : gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }}`}
                  </Text>
                  <Button
                    label={gt`Reindex`}
                    size="inline"
                    tone="text"
                    loading={reindexing}
                    disabled={
                      reindexing ||
                      !canMutateMemory ||
                      embeddingStatus.state === "downloading" ||
                      embeddingStatus.state === "indexing"
                    }
                    onPress={() => void runReindex()}
                  />
                </View>
              ) : null}

              {canMutateMemory ? (
                <View className="gap-2">
                  <AppTextInput
                    accessibilityLabel={gt`New memory note`}
                    value={newSummary}
                    onChangeText={setNewSummary}
                    editable={!saving}
                    maxLength={BOT_MEMORY_SUMMARY_MAX_CHARS}
                    placeholder={gt`Remember a preference, convention, or constraint…`}
                    className="rounded-xl border border-border px-3 py-2 text-sm text-foreground"
                  />
                  <View className="flex-row items-center justify-between gap-2">
                    <View className="flex-row flex-wrap gap-1.5">
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          setNewScopeKind((prev) => (prev === "global" ? "env" : "global"))
                        }
                        className="rounded-lg border border-border px-2.5 py-1"
                      >
                        <Text className="text-xs text-foreground-muted">
                          {newScopeKind === "global"
                            ? gt({ context: "bot memory scope" })`Global`
                            : gt({ context: "bot memory scope" })`Local`}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          setNewKind((prev) =>
                            prev === "preference"
                              ? "fact"
                              : prev === "fact"
                                ? "lesson"
                                : "preference",
                          )
                        }
                        className="rounded-lg border border-border px-2.5 py-1"
                      >
                        <Text className="text-xs text-foreground-muted">{kindLabel(newKind)}</Text>
                      </Pressable>
                    </View>
                    <Button
                      label={gt({ context: "verb, add a memory note" })`Add`}
                      size="inline"
                      tone="secondary"
                      disabled={saving || newSummary.trim().length === 0}
                      onPress={() => void addStructuredMemory()}
                    />
                  </View>
                </View>
              ) : null}

              {filteredItems.length > 0 ? (
                <View className="gap-2">
                  {filteredItems.slice(0, 20).map((item) => (
                    <View key={item.id} className="gap-1.5 border-b border-border/60 pb-2.5">
                      <Text
                        className={
                          item.status === "paused"
                            ? "text-sm text-foreground-muted line-through"
                            : "text-sm text-foreground"
                        }
                      >
                        {item.summary}
                      </Text>
                      <View className="flex-row items-center justify-between gap-2">
                        <Text className="text-xs text-foreground-muted">
                          {item.scopeKind === "global"
                            ? gt({ context: "bot memory scope" })`Global`
                            : item.scopeKind === "env"
                              ? gt({ context: "bot memory scope" })`Local`
                              : item.scopeKey}
                          {" · "}
                          {kindLabel(item.kind)}
                          {item.pinned ? ` · ${gt`Pinned`}` : ""}
                          {item.status === "paused" ? ` · ${gt`Paused`}` : ""}
                        </Text>
                        {canMutateMemory ? (
                          <View className="flex-row items-center gap-3">
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => void togglePin(item)}
                            >
                              <Text className="text-xs text-foreground-muted">
                                {item.pinned ? gt`Unpin` : gt`Pin`}
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => void togglePause(item)}
                            >
                              <Text className="text-xs text-foreground-muted">
                                {item.status === "paused" ? gt`Resume` : gt`Pause`}
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              onPress={() => void deleteItem(item)}
                            >
                              <Text className="text-xs text-danger-foreground">{gt`Delete`}</Text>
                            </Pressable>
                          </View>
                        ) : null}
                      </View>
                    </View>
                  ))}
                </View>
              ) : (
                <Text className="text-xs text-foreground-muted">{gt`No memory notes yet.`}</Text>
              )}
            </View>
          ) : null}

          <View className="gap-2">
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt`Durable notes the assistant keeps across conversations.`}
            </Text>
            {memoryQuery.error !== null ? (
              <Text className="text-xs text-danger-foreground">{memoryQuery.error}</Text>
            ) : null}
            {memory === null && memoryQuery.isPending ? (
              <View className="items-center py-4">
                <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
              </View>
            ) : (
              <AppTextInput
                accessibilityLabel={gt`Bot memory`}
                value={memoryText}
                onChangeText={setMemoryDraft}
                editable={canUpdateMemory && !saving}
                multiline
                numberOfLines={8}
                textAlignVertical="top"
                className="min-h-40 rounded-xl border border-border px-3 py-2.5 font-mono text-sm text-foreground"
              />
            )}
            {memoryQuery.error !== null || (memory === null && memoryQuery.isPending) ? null : (
              <View className="flex-row justify-end">
                <Button
                  label={gt`Reload memory`}
                  size="inline"
                  tone="text"
                  loading={memoryQuery.isPending}
                  onPress={memoryQuery.refresh}
                />
              </View>
            )}
          </View>
          <View className="gap-2">
            <Text className="text-sm font-t3-semibold text-foreground">
              {gt`Custom instructions`}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt`Standing guidance synced into the assistant's AGENTS.md.`}
            </Text>
            <AppTextInput
              accessibilityLabel={gt`Custom instructions`}
              value={instructionsText}
              onChangeText={setInstructionsDraft}
              editable={canUpdateInstructions && !saving}
              multiline
              numberOfLines={5}
              textAlignVertical="top"
              placeholder={gt`Add personality, preferences, or standing instructions…`}
              className="min-h-28 rounded-xl border border-border px-3 py-2.5 text-sm text-foreground"
            />
          </View>
        </ScrollView>
      </KeyboardSheetBody>
    </Sheet>
  );
}
