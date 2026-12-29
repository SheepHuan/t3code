import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectIconColor,
  TagId,
  TagName,
  TrimmedNonEmptyString,
  type TagRegistrySnapshot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const cache = yield* Persistence.EnvironmentCacheStore;
      const first = EnvironmentId.make("query-first");
      const second = EnvironmentId.make("query-second");
      const tagId = TagId.make("11111111-1111-4111-8111-111111111111");
      const timestamp = IsoDateTime.make("2026-12-24T00:00:00.000Z");
      const snapshot: TagRegistrySnapshot = {
        tags: [
          {
            id: tagId,
            name: TagName.make("T3code"),
            normalizedName: "t3code",
            color: ProjectIconColor.make("blue"),
            sortOrder: 0,
            pinnedAt: null,
            createdAt: timestamp,
            updatedAt: timestamp,
            updatedByEnvironmentId: first,
            deletedAt: null,
            mergedIntoTagId: null,
          },
        ],
        repositoryTags: [
          {
            repositoryKey: TrimmedNonEmptyString.make("github.com/org/t3code"),
            tagId,
            updatedAt: timestamp,
            updatedByEnvironmentId: first,
            deletedAt: null,
          },
        ],
      };

      yield* store.save(first, "pr", "cached");
      yield* cache.saveTags(first, snapshot);
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(second, "pr")).toEqual(Option.none());
      expect(yield* cache.loadTags(first)).toEqual(Option.some(snapshot));
      expect(yield* cache.loadTags(second)).toEqual(Option.none());

      yield* cache.clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
      expect(yield* cache.loadTags(first)).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
