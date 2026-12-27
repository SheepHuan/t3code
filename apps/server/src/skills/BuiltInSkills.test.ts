import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { IsoDateTime, NonNegativeInt, SkillDigest, type SkillTarget } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import {
  BUILT_IN_BOT_PET_CREATOR_SKILL_ID,
  BUILT_IN_BOT_PET_CREATOR_SKILL_MD,
  seedBuiltInSkills,
} from "./BuiltInSkills.ts";
import * as SkillHost from "./SkillHost.ts";
import * as SkillManager from "./SkillManager.ts";
import * as SkillPackages from "./SkillPackages.ts";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";

const makeBuiltInSkillTestLayer = (directory: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const target = path.join(directory, "agent", "skills");
      const targets = yield* Ref.make<ReadonlyArray<SkillTarget>>([
        { id: "fixture", label: "Fixture", directory: target },
      ]);
      const configLayer = ServerConfig.layerTest(directory, directory);
      const settingsLayer = Settings.ServerSettingsService.layerTest({});
      const baseDeps = Layer.mergeAll(
        ServerEnvironment.layerIdentity,
        SkillPackages.layer,
        SkillProjectionRegistry.layer,
        SkillSyncStore.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
        Layer.succeed(SkillHost.SkillHost, {
          targets: Ref.get(targets),
          discovered: Effect.succeed([]),
          busy: Effect.succeed(false),
          refresh: () => Effect.void,
        }),
      ).pipe(
        Layer.provideMerge(settingsLayer),
        Layer.provideMerge(configLayer),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(NodeCrypto.layer),
      );

      return SkillManager.layer.pipe(Layer.provideMerge(baseDeps));
    }),
  );

describe("BuiltInSkills", () => {
  it.effect(
    "keeps the embedded t3-bot-pet-creator SKILL.md byte-for-byte in sync with skills/t3-bot-pet-creator/SKILL.md",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoSkillPath = path.resolve(
          import.meta.dirname,
          "../../../../skills/t3-bot-pet-creator/SKILL.md",
        );
        const fileContents = yield* fs.readFileString(repoSkillPath);
        expect(BUILT_IN_BOT_PET_CREATOR_SKILL_MD).toBe(fileContents);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("seeds t3-bot-pet-creator idempotently and respects explicit deletion", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-builtin-skills-test-" });
      const testLayer = makeBuiltInSkillTestLayer(directory);

      yield* Effect.gen(function* () {
        yield* seedBuiltInSkills();
        // Second call is idempotent and leaves the active skill intact.
        yield* seedBuiltInSkills();

        const manager = yield* SkillManager.SkillManager;
        const definition = yield* manager.getSyncedDefinition(BUILT_IN_BOT_PET_CREATOR_SKILL_ID);
        expect(definition).not.toBeNull();
        expect(definition?.deleted.value).toBeNull();
        expect(definition?.propagation.value.mode).toBe("local-only");

        const syncedState = yield* manager.listSyncedState;
        const installation = syncedState.installations.find(
          (item) => item.skillId === BUILT_IN_BOT_PET_CREATOR_SKILL_ID,
        );
        expect(installation?.status).toBe("installed");
        expect(installation?.installedDigest).toBe(definition!.desiredRelease.value.digest);

        const file = yield* manager.readPackageFile({
          skillId: BUILT_IN_BOT_PET_CREATOR_SKILL_ID,
          digest: definition!.desiredRelease.value.digest,
          file: "SKILL.md",
        });
        expect(file.text).toBe(BUILT_IN_BOT_PET_CREATOR_SKILL_MD);

        // User-published local edits (non-builtin versionLabel) survive subsequent startup seeding.
        const customDigest = SkillDigest.make("b".repeat(64));
        yield* manager.applyRemoteDefinitions({
          definitions: [
            {
              ...definition!,
              desiredRelease: {
                value: {
                  ...definition!.desiredRelease.value,
                  digest: customDigest,
                  versionLabel: "custom-user-v1",
                },
                clock: {
                  physicalMs: NonNegativeInt.make(definition!.desiredRelease.clock.physicalMs + 10),
                  logical: NonNegativeInt.make(0),
                  environmentId: syncedState.environmentId,
                },
              },
            },
          ],
        });
        yield* seedBuiltInSkills();
        const afterUserEdit = yield* manager.getSyncedDefinition(BUILT_IN_BOT_PET_CREATOR_SKILL_ID);
        expect(afterUserEdit?.desiredRelease.value.digest).toBe(customDigest);

        // Recording a deletion tombstone ensures startup seeding never resurrects a deleted built-in skill.
        yield* manager.applyRemoteDefinitions({
          definitions: [
            {
              ...definition!,
              deleted: {
                value: IsoDateTime.make("2099-01-01T00:00:00.000Z"),
                clock: {
                  physicalMs: NonNegativeInt.make(definition!.deleted.clock.physicalMs + 10_000),
                  logical: NonNegativeInt.make(0),
                  environmentId: syncedState.environmentId,
                },
              },
            },
          ],
        });
        yield* seedBuiltInSkills();
        const afterDelete = yield* manager.getSyncedDefinition(BUILT_IN_BOT_PET_CREATOR_SKILL_ID);
        expect(afterDelete?.deleted.value).not.toBeNull();
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "self-heals when an interrupted first seed wrote the definition without importing the version archive",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-builtin-skills-heal-" });
        const testLayer = makeBuiltInSkillTestLayer(directory);

        yield* Effect.gen(function* () {
          const manager = yield* SkillManager.SkillManager;
          const packages = yield* SkillPackages.SkillPackages;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-builtin-inspect-" });
          yield* fs.writeFileString(
            path.join(tempDir, "SKILL.md"),
            BUILT_IN_BOT_PET_CREATOR_SKILL_MD,
          );
          const inspected = yield* packages.inspect(tempDir);
          const state = yield* manager.listSyncedState;
          const nowMs = yield* Clock.currentTimeMillis;
          const clock = {
            physicalMs: NonNegativeInt.make(nowMs),
            logical: NonNegativeInt.make(0),
            environmentId: state.environmentId,
          };

          // Simulate a crash right after applyRemoteDefinitions before importVersionArchive ran.
          yield* manager.applyRemoteDefinitions({
            definitions: [
              {
                id: BUILT_IN_BOT_PET_CREATOR_SKILL_ID,
                createdAt: IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(nowMs))),
                createdByEnvironmentId: state.environmentId,
                meta: {
                  value: {
                    name: inspected.name,
                    description: inspected.description,
                    source: {
                      kind: "local",
                      sourceId: "t3-builtin",
                      locator: `builtin:${BUILT_IN_BOT_PET_CREATOR_SKILL_ID}`,
                      requestedSkill: BUILT_IN_BOT_PET_CREATOR_SKILL_ID,
                    },
                    policy: "pinned",
                  },
                  clock,
                },
                desiredRelease: {
                  value: {
                    digest: inspected.digest,
                    versionLabel: "builtin-3",
                    changeKind: "manual",
                    updatedByEnvironmentId: state.environmentId,
                  },
                  clock,
                },
                propagation: {
                  value: { mode: "local-only", originEnvironmentId: state.environmentId },
                  clock,
                },
                scope: {
                  value: { environments: { mode: "all" }, tags: { mode: "all" } },
                  clock,
                },
                deleted: { value: null, clock },
              },
            ],
          });

          yield* seedBuiltInSkills();

          const synced = yield* manager.listSyncedState;
          const installation = synced.installations.find(
            (item) => item.skillId === BUILT_IN_BOT_PET_CREATOR_SKILL_ID,
          );
          expect(installation?.status).toBe("installed");
          expect(installation?.installedDigest).toBe(inspected.digest);
          const file = yield* manager.readPackageFile({
            skillId: BUILT_IN_BOT_PET_CREATOR_SKILL_ID,
            digest: inspected.digest,
            file: "SKILL.md",
          });
          expect(file.text).toBe(BUILT_IN_BOT_PET_CREATOR_SKILL_MD);
        }).pipe(Effect.provide(testLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
