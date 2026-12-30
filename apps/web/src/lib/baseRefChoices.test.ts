import { describe, expect, it } from "vite-plus/test";

import { buildBaseRefChoices, filterBaseRefChoices } from "./baseRefChoices";

const makeRef = (name: string, remoteName?: string) => ({
  name,
  isRemote: remoteName !== undefined,
  ...(remoteName === undefined ? {} : { remoteName }),
  current: false,
  isDefault: false,
  worktreePath: null,
});

describe("filterBaseRefChoices", () => {
  it("finds branches for a search with a space as the branch picker does", () => {
    const choices = buildBaseRefChoices(
      [makeRef("fix-login"), makeRef("release")],
      [makeRef("origin/fix-login-page", "origin")],
    );
    expect(filterBaseRefChoices(choices, "fix login").map((choice) => choice.label)).toEqual([
      "fix-login",
      "origin/fix-login-page",
    ]);
  });

  it("finds a Greek branch when the uppercase query prefix ends in sigma", () => {
    const choices = buildBaseRefChoices(
      [
        {
          name: "feature/ΟΣΑ",
          isRemote: false,
          current: false,
          isDefault: false,
          worktreePath: null,
        },
      ],
      [],
    );
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      expect(filterBaseRefChoices(choices, query).map((choice) => choice.label)).toEqual([
        "feature/ΟΣΑ",
      ]);
    }
  });
});
