// oxlint-disable effecttsgo/node-builtin-import -- CLI reads local photo/frame paths directly before delegating atomic writes to BotPetService helpers.
import * as NodeFS from "node:fs";

import {
  BOT_PET_MAX_FRAME_BYTES,
  BOT_PET_MAX_SPRITESHEET_BYTES,
  BOT_PET_STYLES,
  BotPetError,
  BotPetName,
  BotPetPackFormat,
  type BotPetPackFrames,
  type BotPetStyle,
  CustomBotPetId,
  customBotPetStyle,
  isBotPetStyle,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag } from "effect/cli";

import {
  deleteBotPetPackFromDir,
  publishBotPetPackToDir,
  readCatalogSync,
} from "../botPets/BotPetService.ts";
import { generateBotPetPackFromPhotoFile, type PhotoToPetStyle } from "../botPets/photoToPet.ts";
import { expandHomePath } from "../os-jank.ts";
import { baseDirFlag } from "./config.ts";
import { resolveSettingsPaths, updateSettingsFile } from "./theme.ts";

const encodePrettyUnknownJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));
const decodeCustomBotPetId = Schema.decodeUnknownEffect(CustomBotPetId);
const decodeBotPetName = Schema.decodeUnknownEffect(BotPetName);
const decodeBotPetFormat = Schema.decodeUnknownEffect(BotPetPackFormat);
const isBotPetError = Schema.is(BotPetError);

const updateSettingsBotPetStyle = Effect.fn("cli.botPet.updateSettingsStyle")(function* (
  settingsPath: string,
  style: BotPetStyle,
) {
  yield* updateSettingsFile(settingsPath, (settings) => ({
    ...settings,
    botPetStyle: style,
  }));
});

const parsePetId = (id: string) =>
  decodeCustomBotPetId(id).pipe(
    Effect.tapError((cause) => Effect.logDebug("Invalid custom pet id", { id, cause })),
    Effect.mapError(
      () =>
        new BotPetError({
          reason: "invalid",
          message: `Invalid custom pet id "${id}". Use 1-48 lowercase letters, digits, or hyphens.`,
        }),
    ),
  );

const parsePetName = (name: string) =>
  decodeBotPetName(name).pipe(
    Effect.tapError((cause) => Effect.logDebug("Invalid custom pet name", { cause })),
    Effect.mapError(
      () =>
        new BotPetError({
          reason: "invalid",
          message: `Invalid custom pet name "${name}".`,
        }),
    ),
  );

const parsePetFormat = (format: string) =>
  decodeBotPetFormat(format).pipe(
    Effect.tapError((cause) => Effect.logDebug("Invalid custom pet format", { format, cause })),
    Effect.mapError(
      () =>
        new BotPetError({
          reason: "invalid",
          message: `Invalid format "${format}". Expected "webp", "svg", or "spritesheet".`,
        }),
    ),
  );

const listSubcommand = Command.make("list", {
  baseDir: baseDirFlag,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Output JSON catalog."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("List built-in and published custom Bot pets on this machine."),
  Command.withHandler(
    Effect.fn("cli.botPet.list")(function* ({ baseDir, json }) {
      const paths = yield* resolveSettingsPaths(baseDir);
      const catalog = readCatalogSync(paths.botPetsDir);
      const active = catalog.packs.filter((pack) => pack.deletedAt === null);
      if (json) {
        yield* Console.log(
          yield* encodePrettyUnknownJson({
            builtIn: [...BOT_PET_STYLES],
            custom: active,
            botPetsDir: paths.botPetsDir,
          }),
        );
        return;
      }
      yield* Console.log(`Built-in pets: ${BOT_PET_STYLES.join(", ")}`);
      if (active.length === 0) {
        yield* Console.log("Custom pets: (none)");
        return;
      }
      yield* Console.log("Custom pets:");
      for (const pack of active) {
        const formatDetail =
          pack.format === "spritesheet" && pack.spriteLayout !== undefined
            ? `spritesheet ${pack.spriteLayout.cols}x${pack.spriteLayout.rows}`
            : pack.format;
        yield* Console.log(
          `  - ${customBotPetStyle(pack.id)}  "${pack.name}"  (${formatDetail}, ${pack.states.length} states, ${pack.sizeBytes} B)`,
        );
      }
    }),
  ),
);

const publishSubcommand = Command.make("publish", {
  baseDir: baseDirFlag,
  id: Flag.String("id").pipe(
    Flag.withDescription("Custom pet slug (lowercase letters, digits, hyphens)."),
  ),
  name: Flag.String("name").pipe(Flag.withDescription("Display name for the custom pet.")),
  format: Flag.String("format").pipe(
    Flag.withDescription('Frame format: "webp", "svg", or "spritesheet".'),
  ),
  idle: Flag.String("idle").pipe(Flag.withDescription("Path to the idle state frame (required).")),
  sheet: Flag.optional(
    Flag.String("sheet").pipe(
      Flag.withDescription(
        'Path to the static WebP sprite sheet (required when format is "spritesheet").',
      ),
    ),
  ),
  working: Flag.optional(
    Flag.String("working").pipe(Flag.withDescription("Path to working frame.")),
  ),
  attention: Flag.optional(
    Flag.String("attention").pipe(Flag.withDescription("Path to attention frame.")),
  ),
  stuck: Flag.optional(Flag.String("stuck").pipe(Flag.withDescription("Path to stuck frame."))),
  celebrate: Flag.optional(
    Flag.String("celebrate").pipe(Flag.withDescription("Path to celebrate frame.")),
  ),
  select: Flag.Boolean("select").pipe(
    Flag.withDescription("Also set this custom pet as this environment's active Bot pet."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Publish a validated custom Bot pet pack from frame files."),
  Command.withHandler(
    Effect.fn("cli.botPet.publish")(function* ({
      baseDir,
      id,
      name,
      format,
      idle,
      sheet,
      working,
      attention,
      stuck,
      celebrate,
      select,
    }) {
      const petId = yield* parsePetId(id);
      const petName = yield* parsePetName(name);
      const petFormat = yield* parsePetFormat(format);

      const readBase64 = Effect.fn("cli.botPet.readFrame")(function* (
        filePath: string,
        maxBytes: number,
      ) {
        const expanded = yield* expandHomePath(filePath);
        return yield* Effect.try({
          try: () => {
            const stat = NodeFS.statSync(expanded);
            if (!stat.isFile()) {
              throw new BotPetError({
                reason: "invalid",
                message: `Frame path "${expanded}" is not a regular file.`,
              });
            }
            if (stat.size > maxBytes) {
              throw new BotPetError({
                reason: "too_large",
                message: `Frame file "${expanded}" (${stat.size} bytes) exceeds the ${maxBytes} byte limit.`,
              });
            }
            return NodeFS.readFileSync(expanded).toString("base64");
          },
          catch: (cause) =>
            isBotPetError(cause)
              ? cause
              : new BotPetError({
                  reason: "not_found",
                  message: `Could not read frame file "${expanded}": ${String(cause)}`,
                }),
        });
      });

      const frames: BotPetPackFrames = {
        idle: yield* readBase64(idle, BOT_PET_MAX_FRAME_BYTES),
        ...(Option.isSome(sheet)
          ? { sheet: yield* readBase64(sheet.value, BOT_PET_MAX_SPRITESHEET_BYTES) }
          : {}),
        ...(Option.isSome(working)
          ? { working: yield* readBase64(working.value, BOT_PET_MAX_FRAME_BYTES) }
          : {}),
        ...(Option.isSome(attention)
          ? { attention: yield* readBase64(attention.value, BOT_PET_MAX_FRAME_BYTES) }
          : {}),
        ...(Option.isSome(stuck)
          ? { stuck: yield* readBase64(stuck.value, BOT_PET_MAX_FRAME_BYTES) }
          : {}),
        ...(Option.isSome(celebrate)
          ? { celebrate: yield* readBase64(celebrate.value, BOT_PET_MAX_FRAME_BYTES) }
          : {}),
      };

      const paths = yield* resolveSettingsPaths(baseDir);
      const { manifest } = yield* publishBotPetPackToDir(paths.botPetsDir, {
        id: petId,
        name: petName,
        format: petFormat,
        frames,
      });

      const styleRef = customBotPetStyle(manifest.id);
      if (select) {
        yield* updateSettingsBotPetStyle(paths.settingsPath, styleRef);
      }

      yield* Console.log(
        yield* encodePrettyUnknownJson({
          style: styleRef,
          manifest,
          selected: select,
        }),
      );
    }),
  ),
);

const generateSubcommand = Command.make("generate", {
  photo: Argument.String("photo").pipe(Argument.withDescription("Path to the source photo.")),
  baseDir: baseDirFlag,
  id: Flag.String("id").pipe(
    Flag.withDescription("Custom pet slug (lowercase letters, digits, hyphens)."),
  ),
  name: Flag.String("name").pipe(Flag.withDescription("Display name for the custom pet.")),
  style: Flag.optional(
    Flag.String("style").pipe(
      Flag.withDescription(
        'Generation mode: "sticker" (128x128 WebP, SVG fallback) or "pixel" (crisp SVG).',
      ),
    ),
  ),
  select: Flag.Boolean("select").pipe(
    Flag.withDescription("Also set the generated pet as this environment's active Bot pet."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Generate and publish a 5-state custom Bot pet pack from a photo."),
  Command.withHandler(
    Effect.fn("cli.botPet.generate")(function* ({ photo, baseDir, id, name, style, select }) {
      const petId = yield* parsePetId(id);
      const petName = yield* parsePetName(name);
      const requestedStyle = Option.getOrElse(style, () => "sticker");
      if (requestedStyle !== "sticker" && requestedStyle !== "pixel") {
        return yield* new BotPetError({
          reason: "invalid",
          message: `Invalid style "${requestedStyle}". Expected "sticker" or "pixel".`,
        });
      }
      const mode: PhotoToPetStyle = requestedStyle;
      const expandedPhoto = yield* expandHomePath(photo);
      const platform = yield* HostProcess.Platform;
      const generated = yield* Effect.try({
        try: () => generateBotPetPackFromPhotoFile(expandedPhoto, mode, platform),
        catch: (cause) =>
          isBotPetError(cause)
            ? cause
            : new BotPetError({
                reason: "invalid",
                message: `Failed to generate pet pack from photo: ${String(cause)}`,
              }),
      });

      const paths = yield* resolveSettingsPaths(baseDir);
      const { manifest } = yield* publishBotPetPackToDir(paths.botPetsDir, {
        id: petId,
        name: petName,
        format: generated.format,
        frames: generated.frames,
      });

      const styleRef = customBotPetStyle(manifest.id);
      if (select) {
        yield* updateSettingsBotPetStyle(paths.settingsPath, styleRef);
      }

      yield* Console.log(
        yield* encodePrettyUnknownJson({
          style: styleRef,
          format: manifest.format,
          states: manifest.states,
          sizeBytes: manifest.sizeBytes,
          digest: manifest.digest,
          selected: select,
        }),
      );
    }),
  ),
);

const selectSubcommand = Command.make("select", {
  style: Argument.String("style").pipe(
    Argument.withDescription('Pet style id: "hakimi", "dewey", "pixel_cat", or "custom:<id>".'),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Select the active Bot pet style on this environment."),
  Command.withHandler(
    Effect.fn("cli.botPet.select")(function* ({ style, baseDir }) {
      if (!isBotPetStyle(style)) {
        return yield* new BotPetError({
          reason: "invalid",
          message: `Invalid Bot pet style "${style}". Expected "hakimi", "dewey", "pixel_cat", or "custom:<id>".`,
        });
      }
      const paths = yield* resolveSettingsPaths(baseDir);
      yield* updateSettingsBotPetStyle(paths.settingsPath, style);
      yield* Console.log(`Selected Bot pet style: ${style}`);
    }),
  ),
);

const deleteSubcommand = Command.make("delete", {
  id: Argument.String("id").pipe(Argument.withDescription("Custom pet slug to remove.")),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Delete a published custom Bot pet (syncs tombstone to linked peers)."),
  Command.withHandler(
    Effect.fn("cli.botPet.delete")(function* ({ id, baseDir }) {
      const petId = yield* parsePetId(id);
      const paths = yield* resolveSettingsPaths(baseDir);
      const { manifest } = yield* deleteBotPetPackFromDir(paths.botPetsDir, { id: petId });
      yield* Console.log(`Deleted custom Bot pet: ${manifest.id}`);
    }),
  ),
);

export const botPetCommand = Command.make("bot-pet").pipe(
  Command.withDescription("List, generate, publish, select, or delete custom Bot pets."),
  Command.withSubcommands([
    listSubcommand,
    generateSubcommand,
    publishSubcommand,
    selectSubcommand,
    deleteSubcommand,
  ]),
);
