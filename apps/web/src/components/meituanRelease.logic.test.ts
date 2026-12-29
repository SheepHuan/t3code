import { expect, it } from "vite-plus/test";
import { defaultRepairLimit, releaseChoices, releaseRepositories } from "./meituanRelease.logic";

it("keeps unchanged and unchecked repositories out of both the release and the repair limit", () => {
  const checkout = {
    alias: "api",
    repository: "team/api",
    branch: "feature",
    headSha: "abc",
    dirty: false,
    changed: true,
    releases: ["api"],
  };
  const defaults = {
    "team/web": { source: "latest-tag", releases: ["old", "web"], repairLimit: 1 },
    "team/docs": { source: "master", releases: ["docs"], repairLimit: 0 },
  } as const;
  const choices = releaseChoices(
    {
      activeRunId: null,
      repositories: [
        checkout,
        { ...checkout, repository: "team/web", dirty: true, releases: ["web", "worker"] },
        { ...checkout, repository: "team/docs", changed: false, releases: ["docs"] },
      ],
    },
    defaults,
  );
  expect(choices.map(({ repo }) => repo.repository)).toEqual(["team/api", "team/web"]);
  expect(defaultRepairLimit(choices, defaults)).toBe(1);
  const api = {
    repository: "team/api",
    branch: "feature",
    headSha: "abc",
    source: "master",
    releases: ["api"],
  };
  expect(releaseRepositories(choices)).toEqual([
    api,
    { ...api, repository: "team/web", source: "latest-tag", releases: ["web"] },
  ]);
  const apiOnly = choices.map((choice) => ({
    ...choice,
    checked: choice.repo.repository === "team/api",
  }));
  expect(releaseRepositories(apiOnly)).toEqual([api]);
  expect(defaultRepairLimit(apiOnly, defaults)).toBe(2);
});

it("does not start a build for ambiguous or obsolete release selections", () => {
  const preview = {
    activeRunId: null,
    repositories: [
      {
        repository: "team/api",
        alias: "api",
        branch: "feature",
        headSha: "abc",
        dirty: true,
        changed: true,
        releases: ["api", "worker"],
      },
    ],
  };
  const choices = releaseChoices(preview, {
    "team/api": { source: "latest-tag", releases: ["removed"], repairLimit: 0 },
  });
  expect(releaseRepositories(choices)).toBeNull();
  expect(
    releaseRepositories(
      choices.map((choice) => ({ ...choice, releases: choice.repo.releases })),
    )?.[0]?.releases,
  ).toEqual(["api", "worker"]);
  expect(releaseRepositories([])).toBeNull();
});
