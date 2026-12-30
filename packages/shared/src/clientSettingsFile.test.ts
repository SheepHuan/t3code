import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { decodeClientSettingsJson, SavedClientSettings } from "./clientSettingsFile.ts";

const decodeSavedClientSettings = Schema.decodeSync(SavedClientSettings);
const decodeUnknownSavedClientSettings = Schema.decodeUnknownSync(SavedClientSettings);

describe("SavedClientSettings", () => {
  it("preserves legacy boringSidebarEnabled: false -> sidebarGroupBy: none migration", () => {
    const decoded = decodeSavedClientSettings({
      boringSidebarEnabled: false,
    });
    expect(decoded.sidebarGroupBy).toBe("none");
  });

  it("keeps explicit sidebarGroupBy over legacy boringSidebarEnabled", () => {
    const decoded = decodeSavedClientSettings({
      boringSidebarEnabled: false,
      sidebarGroupBy: "repository",
    });
    expect(decoded.sidebarGroupBy).toBe("repository");
  });

  it("falls back cleanly when sidebarGroupBy has an unrecognized value", () => {
    expect(
      decodeUnknownSavedClientSettings({
        boringSidebarEnabled: false,
        sidebarGroupBy: "unknown-mode",
      }).sidebarGroupBy,
    ).toBe("none");
    expect(
      decodeUnknownSavedClientSettings({
        sidebarGroupBy: "unknown-mode",
      }).sidebarGroupBy,
    ).toBe(DEFAULT_CLIENT_SETTINGS.sidebarGroupBy);
  });

  it.effect("decodes nested settings JSON while preserving legacy sidebar migration", () =>
    Effect.gen(function* () {
      const decoded = yield* decodeClientSettingsJson(
        JSON.stringify({ settings: { boringSidebarEnabled: false, language: "zh-CN" } }),
      );
      expect(decoded.sidebarGroupBy).toBe("none");
      expect(decoded.language).toBe("zh-CN");
    }),
  );
});
