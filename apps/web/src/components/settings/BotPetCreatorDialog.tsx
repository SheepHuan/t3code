import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { disambiguateCustomBotPetId } from "@t3tools/client-runtime/state/botPets";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_PET_PACK_STATES,
  BotPetName,
  CustomBotPetId,
  customBotPetStyle,
  isValidCustomBotPetId,
  type BotPetPackFrames,
  type BotPetPackManifest,
  type BotPetPackState,
  type BotPetSpriteSheetLayout,
  type BotPetStyle,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { MessageSquareIcon, UploadIcon } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent } from "react";

import {
  generateBotPetPackInBrowser,
  slugifyBotPetId,
  type GeneratedWebBotPetPack,
  type WebPetCreationMode,
} from "../../lib/botPetPhotoGenerator";
import { queueBotHandoff } from "../../lib/botHandoff";
import { useBotPetActions, useMergedBotPetCatalog } from "../../state/botPets";
import { BotPetSprite } from "../bot/BotPetSprite";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const isBotPetName = Schema.is(BotPetName);

function formatKilobytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function estimateBase64Bytes(base64: string): number {
  const trimmed = base64.trim();
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

function buildGeneratedPackFromSaved(
  format: BotPetPackManifest["format"],
  frames: BotPetPackFrames,
  spriteLayout?: BotPetSpriteSheetLayout,
): GeneratedWebBotPetPack {
  const mime = format === "svg" ? "image/svg+xml" : "image/webp";
  const idleDataUrl = `data:${mime};base64,${frames.idle}`;
  const previewDataUrls: Record<BotPetPackState, string> = {
    idle: idleDataUrl,
    working: frames.working ? `data:${mime};base64,${frames.working}` : idleDataUrl,
    attention: frames.attention ? `data:${mime};base64,${frames.attention}` : idleDataUrl,
    stuck: frames.stuck ? `data:${mime};base64,${frames.stuck}` : idleDataUrl,
    celebrate: frames.celebrate ? `data:${mime};base64,${frames.celebrate}` : idleDataUrl,
  };
  let totalBytes = 0;
  for (const state of BOT_PET_PACK_STATES) {
    const encoded = frames[state];
    if (encoded !== undefined) totalBytes += estimateBase64Bytes(encoded);
  }
  if (frames.sheet !== undefined) {
    totalBytes += estimateBase64Bytes(frames.sheet);
  }
  return {
    format,
    frames,
    previewDataUrls,
    ...(frames.sheet !== undefined
      ? { sheetPreviewUrl: `data:image/webp;base64,${frames.sheet}` }
      : {}),
    ...(spriteLayout !== undefined ? { spriteLayout } : {}),
    totalBytes,
  };
}

export function BotPetCreatorDialog({
  open,
  onOpenChange,
  environmentId,
  editingPet = null,
  onSaved,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly editingPet?: BotPetPackManifest | null | undefined;
  readonly onSaved: (style: BotPetStyle) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const stateFileInputRef = useRef<HTMLInputElement | null>(null);
  const encodeGenerationRef = useRef(0);
  const { upsert, fetchPack, reconcileConnected } = useBotPetActions();
  const mergedCatalog = useMergedBotPetCatalog();

  const isEditMode = editingPet !== null;
  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [mode, setMode] = useState<WebPetCreationMode>("sticker");
  const [name, setName] = useState("");
  const [customId, setCustomId] = useState("");
  const [idEditedManually, setIdEditedManually] = useState(false);
  const [generated, setGenerated] = useState<GeneratedWebBotPetPack | null>(null);
  const [loadingSavedPack, setLoadingSavedPack] = useState(false);
  const [syncedEditSessionKey, setSyncedEditSessionKey] = useState("");
  const [pendingReplaceState, setPendingReplaceState] = useState<BotPetPackState | null>(null);
  const [previewSpriteState, setPreviewSpriteState] = useState<BotPetPackState>("idle");
  const [previewJumpNonce, setPreviewJumpNonce] = useState(0);
  const [processing, setProcessing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const stateLabels: Readonly<Record<BotPetPackState, string>> = {
    idle: gt`Idle`,
    working: gt`Working`,
    attention: gt`Attention`,
    stuck: gt`Stuck`,
    celebrate: gt`Celebrate`,
  };

  const resetForm = () => {
    encodeGenerationRef.current += 1;
    setSourceFile(null);
    setMode("sticker");
    setName("");
    setCustomId("");
    setIdEditedManually(false);
    setGenerated(null);
    setLoadingSavedPack(false);
    setSyncedEditSessionKey("");
    setPendingReplaceState(null);
    setPreviewSpriteState("idle");
    setPreviewJumpNonce(0);
    setProcessing(false);
    setSaving(false);
    setErrorMessage(null);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidates in-flight browser photo encoding when the dialog unmounts
  useEffect(
    () => () => {
      encodeGenerationRef.current += 1;
    },
    [],
  );

  const editingPetKey = open && editingPet !== null ? `${editingPet.id}:${editingPet.digest}` : "";
  const editingPetSourceEnvId =
    editingPet !== null
      ? (mergedCatalog.sourceEnvIdByPetId.get(editingPet.id) ??
        mergedCatalog.sourceEnvIdByDigest.get(editingPet.digest) ??
        environmentId)
      : environmentId;

  if (editingPetKey !== syncedEditSessionKey) {
    setSyncedEditSessionKey(editingPetKey);
    if (editingPet !== null && open) {
      setSourceFile(null);
      setMode(editingPet.format === "svg" ? "pixel" : "sticker");
      setName(editingPet.name);
      setCustomId(editingPet.id);
      setIdEditedManually(true);
      setGenerated(null);
      setErrorMessage(null);
      setLoadingSavedPack(true);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the saved custom pet frames from the server when opening in edit mode
  useEffect(() => {
    if (!open || editingPet === null) return;
    let cancelled = false;

    void fetchPack({
      environmentId: editingPetSourceEnvId,
      id: editingPet.id,
      digest: editingPet.digest,
    }).then((result) => {
      if (cancelled) return;
      setLoadingSavedPack(false);
      if (result._tag === "Success") {
        setGenerated(
          buildGeneratedPackFromSaved(
            result.value.manifest.format,
            result.value.frames,
            result.value.manifest.spriteLayout,
          ),
        );
      } else if (!isAtomCommandInterrupted(result)) {
        setErrorMessage(
          thrownErrorMessage(squashAtomCommandFailure(result), m) ??
            gt`Could not load custom pet frames.`,
        );
      }
    });

    return () => {
      cancelled = true;
    };
  }, [editingPet, editingPetSourceEnvId, fetchPack, gt, m, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) resetForm();
    onOpenChange(nextOpen);
  };

  const regenerate = async (file: File, nextMode: WebPetCreationMode) => {
    const generation = encodeGenerationRef.current + 1;
    encodeGenerationRef.current = generation;
    setProcessing(true);
    setErrorMessage(null);
    try {
      const pack = await generateBotPetPackInBrowser(file, nextMode);
      if (encodeGenerationRef.current !== generation) return;
      setGenerated(pack);
    } catch (error) {
      if (encodeGenerationRef.current !== generation) return;
      setGenerated(null);
      setErrorMessage(
        error instanceof Error ? error.message : gt`Could not generate pet frames from this photo.`,
      );
    }
    if (encodeGenerationRef.current === generation) {
      setProcessing(false);
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setSourceFile(file);
    if (!isEditMode) {
      const stem = file.name.replace(/\.[^.]+$/, "").trim();
      const resolvedName = name.trim().length > 0 ? name : stem || gt`My Pet`;
      if (name.trim().length === 0) setName(resolvedName);
      if (!idEditedManually) {
        setCustomId(
          disambiguateCustomBotPetId(slugifyBotPetId(resolvedName), mergedCatalog.activeById),
        );
      }
    }
    void regenerate(file, mode);
  };

  const handleStateFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    const targetState = pendingReplaceState;
    setPendingReplaceState(null);
    if (!file || targetState === null || generated === null) return;
    const generation = encodeGenerationRef.current + 1;
    encodeGenerationRef.current = generation;
    const currentGenerated = generated;
    setProcessing(true);
    setErrorMessage(null);
    try {
      const replacementMode: WebPetCreationMode =
        currentGenerated.format === "svg" ? "pixel" : "sticker";
      const freshPack = await generateBotPetPackInBrowser(file, replacementMode);
      if (encodeGenerationRef.current !== generation) return;
      if (freshPack.format !== currentGenerated.format) {
        setErrorMessage(
          gt`Could not encode this state as ${{ format: currentGenerated.format.toUpperCase() }}. Replace the full photo instead.`,
        );
        setProcessing(false);
        return;
      }
      const frameBase64 = freshPack.frames[targetState] ?? freshPack.frames.idle;
      const nextFrames: BotPetPackFrames = {
        ...currentGenerated.frames,
        [targetState]: frameBase64,
      };
      setGenerated(buildGeneratedPackFromSaved(currentGenerated.format, nextFrames));
    } catch (error) {
      if (encodeGenerationRef.current !== generation) return;
      setErrorMessage(
        error instanceof Error ? error.message : gt`Could not generate pet frames from this photo.`,
      );
    }
    if (encodeGenerationRef.current === generation) {
      setProcessing(false);
    }
  };

  const handleModeChange = (nextValues: readonly string[]) => {
    const next = nextValues[0];
    if (next !== "sticker" && next !== "pixel") return;
    if (next === mode) return;
    setMode(next);
    if (sourceFile !== null) {
      void regenerate(sourceFile, next);
    }
  };

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    if (!isEditMode && !idEditedManually) {
      setCustomId(
        nextName.trim().length > 0
          ? disambiguateCustomBotPetId(slugifyBotPetId(nextName), mergedCatalog.activeById)
          : "",
      );
    }
  };

  const effectiveId = isEditMode ? editingPet.id : customId.trim().toLowerCase();
  const canSave =
    generated !== null &&
    !loadingSavedPack &&
    !processing &&
    !saving &&
    isBotPetName(name.trim()) &&
    isValidCustomBotPetId(effectiveId);

  const handleSave = async () => {
    if (!canSave || generated === null) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      const id = CustomBotPetId.make(effectiveId);
      const result = await upsert({
        environmentId,
        input: {
          id,
          name: BotPetName.make(name.trim()),
          format: generated.format,
          frames: generated.frames,
          ...(isEditMode
            ? {
                expectedUpdatedAt: editingPet.updatedAt,
                expectedDigest: editingPet.digest,
              }
            : { createOnly: true }),
        },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          setErrorMessage(
            thrownErrorMessage(squashAtomCommandFailure(result), m) ??
              gt`Could not save custom Bot pet.`,
          );
        }
        setSaving(false);
        return;
      }
      void reconcileConnected({}).catch(() => undefined);
      onSaved(customBotPetStyle(result.value.id));
      handleOpenChange(false);
    } catch (error) {
      setErrorMessage(thrownErrorMessage(error, m) ?? gt`Could not save custom Bot pet.`);
    }
    setSaving(false);
  };

  const handleCreateWithBotSkill = () => {
    queueBotHandoff(
      environmentId,
      gt`/t3-bot-pet-creator Help me create a custom Bot pet from a photo. I will attach the photo next.`,
    );
    handleOpenChange(false);
    void navigate({ to: "/bot", search: { env: environmentId, view: "router" } });
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {isEditMode ? gt`Edit custom Bot pet` : gt`Create custom Bot pet from photo`}
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <p className="text-xs leading-relaxed text-muted-foreground">
              {isEditMode
                ? gt`Rename this pet, inspect all 5 visual states, click any state tile to replace that frame, or upload a new photo to regenerate the pack.`
                : gt`Upload a photo to automatically trim the background and generate 5 static pet states. Custom pets sync automatically across all connected machines.`}
            </p>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              className="hidden"
              onChange={handleFileChange}
            />
            <input
              ref={stateFileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              className="hidden"
              onChange={(event) => void handleStateFileChange(event)}
            />

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border bg-muted/25 px-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-foreground">
                  {sourceFile !== null
                    ? sourceFile.name
                    : isEditMode
                      ? gt`Regenerate all 5 states from a new photo`
                      : gt`Choose a photo (PNG, JPEG, or WebP)`}
                </p>
                <p className="text-2xs text-muted-foreground">
                  {generated !== null
                    ? generated.format === "spritesheet"
                      ? gt`Animated sprite sheet · ${{ size: formatKilobytes(generated.totalBytes) }}`
                      : gt`${{ format: generated.format.toUpperCase() }} · 5 states · ${{ size: formatKilobytes(generated.totalBytes) }}`
                    : gt`Upload a photo or Codex 8×9 / 8×11 sprite sheet PNG/WebP.`}
                </p>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={processing || saving || loadingSavedPack}
                onClick={() => fileInputRef.current?.click()}
              >
                <UploadIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                {sourceFile !== null || isEditMode ? gt`Replace photo` : gt`Upload photo`}
              </Button>
            </div>

            {(!isEditMode || sourceFile !== null) && generated?.format !== "spritesheet" ? (
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-foreground">{gt`Style`}</span>
                <ToggleGroup
                  variant="outline"
                  size="sm"
                  aria-label={gt`Custom pet generation style`}
                  value={[mode]}
                  onValueChange={handleModeChange}
                >
                  <Toggle value="sticker" disabled={processing || saving}>
                    {gt`Sticker (WebP)`}
                  </Toggle>
                  <Toggle value="pixel" disabled={processing || saving}>
                    {gt`Pixel art (SVG)`}
                  </Toggle>
                </ToggleGroup>
              </div>
            ) : null}

            {loadingSavedPack || processing ? (
              <div className="flex items-center justify-center gap-2 rounded-xl border border-border/60 bg-muted/20 py-6 text-xs text-muted-foreground">
                <Spinner className="size-4" />
                <span>
                  {loadingSavedPack ? gt`Loading 5 pet states…` : gt`Generating 5 pet states…`}
                </span>
              </div>
            ) : generated !== null &&
              generated.format === "spritesheet" &&
              generated.sheetPreviewUrl !== undefined ? (
              <div className="flex flex-col gap-2.5 rounded-xl border border-border/60 bg-muted/20 p-3">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    aria-label={gt`Jump preview`}
                    onClick={() => setPreviewJumpNonce((count) => count + 1)}
                    className="flex size-20 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-border/60 bg-background outline-none transition-colors hover:border-border focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <BotPetSprite
                      sheetUrl={generated.sheetPreviewUrl}
                      layout={generated.spriteLayout}
                      visualState={previewSpriteState}
                      interactive
                      jumpNonce={previewJumpNonce}
                      className="size-16"
                    />
                  </button>
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <div className="flex flex-wrap gap-1.5">
                      {BOT_PET_PACK_STATES.map((state) => (
                        <Button
                          key={state}
                          type="button"
                          size="xs"
                          variant={previewSpriteState === state ? "selected-outline" : "outline"}
                          aria-pressed={previewSpriteState === state}
                          onClick={() => setPreviewSpriteState(state)}
                        >
                          {stateLabels[state]}
                        </Button>
                      ))}
                    </div>
                    <p className="text-2xs text-muted-foreground">
                      {gt`Hover to wave, click to jump, or move your cursor around while idle or working.`}
                    </p>
                  </div>
                </div>
              </div>
            ) : generated !== null ? (
              <div className="flex flex-col gap-1.5">
                <div className="grid grid-cols-5 gap-2 rounded-xl border border-border/60 bg-muted/20 p-3">
                  {BOT_PET_PACK_STATES.map((state) => (
                    <SharedTooltipTrigger
                      key={state}
                      label={gt`Click to replace ${{ state: stateLabels[state] }} frame`}
                      render={
                        <button
                          type="button"
                          disabled={processing || saving}
                          aria-label={gt`Replace ${{ state: stateLabels[state] }} frame`}
                          onClick={() => {
                            setPendingReplaceState(state);
                            stateFileInputRef.current?.click();
                          }}
                          className="group flex cursor-pointer flex-col items-center gap-1.5 rounded-lg p-1 outline-none transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                        />
                      }
                    >
                      <div className="flex size-12 items-center justify-center rounded-lg border border-border/50 bg-background group-hover:border-border">
                        <img
                          src={generated.previewDataUrls[state]}
                          alt={stateLabels[state]}
                          className="size-9 object-contain"
                        />
                      </div>
                      <span className="text-2xs text-muted-foreground">{stateLabels[state]}</span>
                    </SharedTooltipTrigger>
                  ))}
                </div>
                <p className="text-2xs text-muted-foreground">
                  {gt`Click any state above to replace just that frame.`}
                </p>
              </div>
            ) : null}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">{gt`Pet name`}</span>
                <Input
                  size="sm"
                  value={name}
                  maxLength={64}
                  placeholder={gt`Mochi`}
                  disabled={saving}
                  onChange={(event) => handleNameChange(event.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground">{gt`Pet ID`}</span>
                <Input
                  size="sm"
                  value={customId}
                  maxLength={48}
                  placeholder="mochi"
                  disabled={saving || isEditMode}
                  onChange={(event) => {
                    setIdEditedManually(true);
                    setCustomId(event.target.value);
                  }}
                />
              </label>
            </div>

            {errorMessage !== null ? (
              <p className="text-xs text-destructive" role="alert">
                {errorMessage}
              </p>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter>
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={handleCreateWithBotSkill}
            >
              <MessageSquareIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
              {gt`Stylize with Bot Skill`}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() => handleOpenChange(false)}
              >
                {gt`Cancel`}
              </Button>
              <Button type="button" size="sm" disabled={!canSave} onClick={() => void handleSave()}>
                {saving ? <Spinner className="size-3.5" /> : null}
                {isEditMode ? gt`Save changes` : gt`Save & use pet`}
              </Button>
            </div>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
