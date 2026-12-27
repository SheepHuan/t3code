import {
  IsoDateTime,
  NonNegativeInt,
  type SkillClock,
  type SkillDefinition,
  SkillId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SkillManager from "./SkillManager.ts";
import * as SkillPackages from "./SkillPackages.ts";

export const BUILT_IN_BOT_PET_CREATOR_SKILL_ID = SkillId.make("t3-bot-pet-creator");

export const BUILT_IN_BOT_PET_CREATOR_SKILL_MD = `---
name: t3-bot-pet-creator
description: Turn a user-uploaded photo (or illustration) into a custom 5-state T3 Code Bot pet pack (static transparent 128x128 WebP or crisp SVG), publish it to the current environment, activate it, and let T3 Code sync it across all connected machines. Use when the user attaches a photo or asks to create, customize, update, or generate a Bot pet.
---

# T3 Bot Pet Creator

Create a custom Bot pet for T3 Code from any photo the user uploads (pet, avatar, plushie, mascot, or sketch). Published packs automatically sync across linked peers and connected clients via content-hash deduplication.

## Hard rules

- **Static frames only**: No animated WebP (\`ANIM\`/\`ANMF\`), no SVG \`<animate*>\` / \`@keyframes\`, no \`<script>\` / \`<foreignObject>\` / external URLs. T3 Code rejects animated or unsafe packs.
- **Size & dimension caps**: WebP frames must be transparent static \`128x128\` (max \`256x256\`), max \`160 KB\` per frame, max \`512 KB\` total per pack. SVG frames must declare a \`viewBox\` and stay within \`512 KB\` total.
- **5 visual states**: \`idle\` (required), \`working\`, \`attention\`, \`stuck\`, \`celebrate\`. (\`offline\` reuses \`idle\` at reduced opacity.)
- **Slug format**: \`--id\` uses \`1–48\` lowercase ASCII letters, digits, and hyphens (\`a-z0-9-\`), excluding reserved names (\`dewey\`, \`pixel_cat\`, \`pixel-cat\`, \`follow\`, \`default\`, \`icon\`).

## Workflow

0. **Locate the \`t3\` CLI**:
   - Check \`command -v t3\`.
   - If \`t3\` is not on \`$PATH\` (common on Electron Desktop when PATH integration is not yet enabled), check common launcher locations in order:
     1. \`"$T3_CLI_BIN"\` (if set) -> \`T3_CMD=("$T3_CLI_BIN")\`
     2. \`"$HOME/.local/bin/t3"\`, \`"/opt/homebrew/bin/t3"\`, \`"/usr/local/bin/t3"\` -> \`T3_CMD=("<path>")\`
     3. In a T3 Code source checkout -> \`T3_CMD=(node apps/server/src/bin.ts)\`
   - Store the first working invocation in a shell array \`T3_CMD=(...)\` and call it as \`"\${T3_CMD[@]}"\`. If none exists, let the user know they can click **Settings → General → Install \`t3\` command** (Desktop) or upload their photo directly in **Settings → Bot → Create from photo** without needing the CLI.
1. **Locate the photo**: Find the attached photo path from the user's message. If no photo is attached, ask the user to upload one (PNG, JPEG, WebP, or HEIC) and optionally state their preferred pet name and style (\`sticker\` transparent WebP or \`pixel\` crisp SVG).
2. **Choose generation path**:
   - **Fast / zero-key default (works offline on every machine)**: Run the built-in T3 CLI generator directly:
     \`\`\`bash
     "\${T3_CMD[@]}" bot-pet generate "<photo-path>" \\
       --id "<slug>" \\
       --name "<display-name>" \\
       --style sticker \\
       --select
     \`\`\`
     - \`--style sticker\` cuts out the background, crops and centers the subject to \`128x128\`, adds crisp flat state badges (\`working\`, \`attention\`, \`stuck\`, \`celebrate\`), encodes 5 static transparent WebP frames (automatically falling back to crisp 24×24 pixel-art SVG if Pillow is unavailable), publishes the pack, and selects it on this environment.
     - Use \`--style pixel\` if the user specifically asks for pixel art or a lightweight pure-SVG pet.
   - **AI-stylized mascot path (when an image-generation tool is available and the user wants a stylized/chibi/mascot redraw)**:
     1. Generate a clean transparent-background chibi/sticker version of the subject (centered, generous silhouette, readable at 18px–42px), or 5 matching state poses (\`idle\`, \`working\`, \`attention\`, \`stuck\`, \`celebrate\`).
     2. Resize each frame to \`128x128\` static transparent WebP (or produce clean static SVGs with \`viewBox="0 0 24 24"\`).
     3. Publish and activate via:
        \`\`\`bash
        "\${T3_CMD[@]}" bot-pet publish \\
          --id "<slug>" \\
          --name "<display-name>" \\
          --format webp \\
          --idle "/path/to/idle.webp" \\
          --working "/path/to/working.webp" \\
          --attention "/path/to/attention.webp" \\
          --stuck "/path/to/stuck.webp" \\
          --celebrate "/path/to/celebrate.webp" \\
          --select
        \`\`\`
3. **Verify & report**:
   - Confirm the JSON output from \`t3 bot-pet generate\` / \`publish\` (showing \`style: "custom:<slug>"\`, \`format\`, \`states\`, \`sizeBytes\`, \`digest\`).
   - Tell the user their new custom pet is active on this machine and will sync automatically to other connected machines; remind them they can also set per-device or per-environment pet overrides under **Settings → Bot**.

## Other useful commands

- List all built-in and custom pets: \`t3 bot-pet list --json\`
- Switch active environment pet: \`t3 bot-pet select custom:<slug>\` (or \`dewey\` / \`pixel_cat\`)
- Delete a custom pet (syncs deletion across peers): \`t3 bot-pet delete <slug>\`
`;

interface BuiltInSkillSpec {
  readonly skillId: SkillId;
  readonly versionLabel: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly content: string;
    readonly mode: number;
  }>;
}

const BUILT_IN_SKILLS: ReadonlyArray<BuiltInSkillSpec> = [
  {
    skillId: BUILT_IN_BOT_PET_CREATOR_SKILL_ID,
    versionLabel: "builtin-3",
    files: [
      {
        path: "SKILL.md",
        content: BUILT_IN_BOT_PET_CREATOR_SKILL_MD,
        mode: 0o644,
      },
    ],
  },
];

/**
 * Seeds T3 Code's built-in managed skills into the local SkillManager on server startup.
 * Idempotent: skips already-current skills and respects explicit user deletions or local edits.
 */
export const seedBuiltInSkills = Effect.fn("BuiltInSkills.seed")(function* () {
  const skillManager = yield* SkillManager.SkillManager;
  const skillPackages = yield* SkillPackages.SkillPackages;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environmentId = yield* environment.getEnvironmentId;

  for (const spec of BUILT_IN_SKILLS) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-builtin-skill-" });
        for (const file of spec.files) {
          const target = path.join(tempDir, ...file.path.split("/"));
          yield* fs.makeDirectory(path.dirname(target), { recursive: true });
          yield* fs.writeFileString(target, file.content);
        }
        const inspected = yield* skillPackages.inspect(tempDir);
        const existing = yield* skillManager.getSyncedDefinition(spec.skillId);
        if (existing !== null) {
          // Respect explicit deletion or already up-to-date built-in release.
          if (existing.deleted.value !== null) return;
          if (existing.desiredRelease.value.digest === inspected.digest) {
            const activated = yield* skillManager
              .tryActivateLocalVersion({ skillId: spec.skillId, digest: inspected.digest })
              .pipe(Effect.orElseSucceed(() => false));
            if (!activated) {
              // Self-heal when an interrupted first seed wrote the definition before importing
              // the archive. importVersionArchive still enforces scope/deleted guards without
              // overwriting user settings.
              yield* skillManager
                .importVersionArchive({
                  skillId: spec.skillId,
                  digest: inspected.digest,
                  files: spec.files.map((file) => ({
                    path: file.path,
                    contentsBase64: Buffer.from(file.content, "utf8").toString("base64"),
                    mode: file.mode,
                  })),
                })
                .pipe(Effect.ignore);
            }
            return;
          }
          // Only auto-upgrade releases that are still on a T3 built-in versionLabel; leave user-published edits untouched.
          if (
            existing.meta.value.source.sourceId !== "t3-builtin" ||
            existing.desiredRelease.value.versionLabel?.startsWith("builtin-") !== true
          ) {
            return;
          }
        }

        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(nowMs)));
        const existingClock = existing?.desiredRelease.clock;
        const physicalMs = NonNegativeInt.make(
          existingClock !== undefined ? Math.max(nowMs, existingClock.physicalMs + 1) : nowMs,
        );
        const clock: SkillClock = {
          physicalMs,
          logical: NonNegativeInt.make(0),
          environmentId,
        };

        const definition: SkillDefinition = {
          id: spec.skillId,
          createdAt: existing?.createdAt ?? nowIso,
          createdByEnvironmentId: existing?.createdByEnvironmentId ?? environmentId,
          meta: {
            value: {
              name: inspected.name,
              description: inspected.description,
              source: {
                kind: "local",
                sourceId: "t3-builtin",
                locator: `builtin:${spec.skillId}`,
                requestedSkill: spec.skillId,
              },
              policy: "pinned",
            },
            clock,
          },
          desiredRelease: {
            value: {
              digest: inspected.digest,
              versionLabel: spec.versionLabel,
              changeKind: "manual",
              updatedByEnvironmentId: environmentId,
            },
            clock,
          },
          propagation: existing?.propagation ?? {
            value: {
              mode: "local-only",
              originEnvironmentId: environmentId,
            },
            clock,
          },
          scope: existing?.scope ?? {
            value: {
              environments: { mode: "all" },
              tags: { mode: "all" },
            },
            clock,
          },
          deleted: existing?.deleted ?? { value: null, clock },
        };

        yield* skillManager.applyRemoteDefinitions({ definitions: [definition] });
        yield* skillManager.importVersionArchive({
          skillId: spec.skillId,
          digest: inspected.digest,
          files: spec.files.map((file) => ({
            path: file.path,
            contentsBase64: Buffer.from(file.content, "utf8").toString("base64"),
            mode: file.mode,
          })),
        });
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to seed built-in T3 skill.", {
          skillId: spec.skillId,
          cause,
        }),
      ),
    );
  }
});
