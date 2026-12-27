import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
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
  type BotPetPackState,
  type BotPetStyle,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { MessageSquareIcon, UploadIcon } from "lucide-react";
import { useRef, useState, type ChangeEvent } from "react";

import {
  generateBotPetPackInBrowser,
  slugifyBotPetId,
  type GeneratedWebBotPetPack,
  type WebPetCreationMode,
} from "../../lib/botPetPhotoGenerator";
import { queueBotHandoff } from "../../lib/botHandoff";
import { useBotPetActions } from "../../state/botPets";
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
import { Spinner } from "../ui/spinner";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const isBotPetName = Schema.is(BotPetName);

function formatKilobytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function BotPetCreatorDialog({
  open,
  onOpenChange,
  environmentId,
  onSaved,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly onSaved: (style: BotPetStyle) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { upsert, reconcileConnected } = useBotPetActions();

  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [mode, setMode] = useState<WebPetCreationMode>("sticker");
  const [name, setName] = useState("");
  const [customId, setCustomId] = useState("");
  const [idEditedManually, setIdEditedManually] = useState(false);
  const [generated, setGenerated] = useState<GeneratedWebBotPetPack | null>(null);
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
    setSourceFile(null);
    setMode("sticker");
    setName("");
    setCustomId("");
    setIdEditedManually(false);
    setGenerated(null);
    setProcessing(false);
    setSaving(false);
    setErrorMessage(null);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) resetForm();
    onOpenChange(nextOpen);
  };

  const regenerate = async (file: File, nextMode: WebPetCreationMode) => {
    setProcessing(true);
    setErrorMessage(null);
    try {
      const pack = await generateBotPetPackInBrowser(file, nextMode);
      setGenerated(pack);
    } catch (error) {
      setGenerated(null);
      setErrorMessage(
        error instanceof Error ? error.message : gt`Could not generate pet frames from this photo.`,
      );
    }
    setProcessing(false);
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setSourceFile(file);
    const stem = file.name.replace(/\.[^.]+$/, "").trim();
    const resolvedName = name.trim().length > 0 ? name : stem || gt`My Pet`;
    if (name.trim().length === 0) setName(resolvedName);
    if (!idEditedManually) setCustomId(slugifyBotPetId(resolvedName));
    void regenerate(file, mode);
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
    if (!idEditedManually) {
      setCustomId(nextName.trim().length > 0 ? slugifyBotPetId(nextName) : "");
    }
  };

  const effectiveId = customId.trim().toLowerCase();
  const canSave =
    generated !== null &&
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
          <DialogTitle>{gt`Create custom Bot pet from photo`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <p className="text-xs leading-relaxed text-muted-foreground">
              {gt`Upload a photo to automatically trim the background and generate 5 static pet states. Custom pets sync automatically across all connected machines.`}
            </p>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              className="hidden"
              onChange={handleFileChange}
            />

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-border bg-muted/25 px-3.5 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-medium text-foreground">
                  {sourceFile !== null ? sourceFile.name : gt`Choose a photo (PNG, JPEG, or WebP)`}
                </p>
                <p className="text-2xs text-muted-foreground">
                  {generated !== null
                    ? gt`${{ format: generated.format.toUpperCase() }} · 5 states · ${{ size: formatKilobytes(generated.totalBytes) }}`
                    : gt`Best with a clear centered subject on a simple background.`}
                </p>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={processing || saving}
                onClick={() => fileInputRef.current?.click()}
              >
                <UploadIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                {sourceFile !== null ? gt`Replace photo` : gt`Upload photo`}
              </Button>
            </div>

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

            {processing ? (
              <div className="flex items-center justify-center gap-2 rounded-xl border border-border/60 bg-muted/20 py-6 text-xs text-muted-foreground">
                <Spinner className="size-4" />
                <span>{gt`Generating 5 pet states…`}</span>
              </div>
            ) : generated !== null ? (
              <div className="grid grid-cols-5 gap-2 rounded-xl border border-border/60 bg-muted/20 p-3">
                {BOT_PET_PACK_STATES.map((state) => (
                  <div key={state} className="flex flex-col items-center gap-1.5">
                    <div className="flex size-12 items-center justify-center rounded-lg border border-border/50 bg-background">
                      <img
                        src={generated.previewDataUrls[state]}
                        alt={stateLabels[state]}
                        className="size-9 object-contain"
                      />
                    </div>
                    <span className="text-2xs text-muted-foreground">{stateLabels[state]}</span>
                  </div>
                ))}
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
                  disabled={saving}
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
                {gt`Save & use pet`}
              </Button>
            </div>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
