import type {
  MeituanReleasePreview,
  MeituanReleaseStartInput,
  ServerSettings,
} from "@t3tools/contracts";

export type ReleaseDefaults = ServerSettings["meituanReleaseDefaults"];
export type ReleasePreference = ReleaseDefaults[string];
type PreviewRepository = MeituanReleasePreview["repositories"][number];

export interface ReleaseChoice {
  readonly repo: PreviewRepository;
  readonly checked: boolean;
  readonly source: ReleasePreference["source"];
  readonly releases: readonly string[];
}

export function releaseChoices(preview: MeituanReleasePreview, defaults: ReleaseDefaults) {
  return preview.repositories
    .filter((repo) => repo.changed)
    .map((repo): ReleaseChoice => {
      const saved = defaults[repo.repository];
      return {
        repo,
        checked: true,
        source: saved?.source ?? "master",
        releases:
          repo.releases.length === 1
            ? repo.releases
            : repo.releases.filter((release) => saved?.releases.includes(release)),
      };
    });
}

export function defaultRepairLimit(choices: readonly ReleaseChoice[], defaults: ReleaseDefaults) {
  const limits = choices.flatMap(({ repo, checked }) => {
    const saved = checked && defaults[repo.repository];
    return saved ? [saved.repairLimit] : [];
  });
  return limits.length ? Math.min(...limits) : 2;
}

export function releaseRepositories(
  choices: readonly ReleaseChoice[],
): MeituanReleaseStartInput["repositories"] | null {
  const selected = choices.filter((choice) => choice.checked);
  if (
    !selected.length ||
    selected.some(
      ({ repo, releases }) =>
        !repo.branch || !repo.headSha || !releases.length || releases.length > 100,
    )
  )
    return null;
  return selected.map(({ repo: { repository, branch, headSha }, source, releases }) => ({
    repository,
    branch,
    headSha,
    source,
    releases,
  }));
}
