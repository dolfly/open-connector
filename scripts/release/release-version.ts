/**
 * Release version computation for the manual release workflow.
 *
 * `package.json` stays at `0.0.0-development`; the git tags are the only owner
 * of released versions. On `main` a release bumps the latest stable `vX.Y.Z`
 * tag; on `dev` it cuts a `vX.Y.Z-fix.N` fix release on top of the latest
 * stable version. An explicit version may be requested, and a run whose tag
 * already points at the release commit resumes that version instead of
 * failing, so a re-dispatched release stays idempotent.
 */

export type VersionBump = "patch" | "minor" | "major";

/** Which release line a run cuts: `stable` (`X.Y.Z`, on `main`) or `fix` (`X.Y.Z-fix.N`, on `dev`). */
export type ReleaseChannel = "stable" | "fix";

/** A `v*` tag together with the commit it points at (annotated tags peeled). */
export interface TagRef {
  name: string;
  commit: string;
}

export interface ComputeReleaseVersionInput {
  /** `X.Y.Z`, `vX.Y.Z`, `X.Y.Z-fix.N` or `vX.Y.Z-fix.N`; empty to derive it instead. */
  expectedVersion: string;
  versionBump: VersionBump;
  channel: ReleaseChannel;
  tags: readonly TagRef[];
  /** The commit the release is built from (`GITHUB_SHA`). */
  headCommit: string;
}

export interface ReleaseVersion {
  version: string;
  tagName: string;
  /** Latest stable or fix tag before this release, or "" for the first release. */
  previousTag: string;
  /** True when `tagName` already exists at `headCommit` and the run resumes it. */
  resumed: boolean;
  /** True for fix releases, which are published as GitHub prereleases. */
  prerelease: boolean;
}

function isNumericSegment(segment: string): boolean {
  return /^(0|[1-9]\d*)$/.test(segment);
}

/** Accepts exactly `X.Y.Z` with numeric segments; prereleases and build metadata are not releasable here. */
export function isStableSemver(version: string): boolean {
  const segments = version.split(".");
  return segments.length === 3 && segments.every(isNumericSegment);
}

function parseStableTag(tag: string): number[] | undefined {
  if (!tag.startsWith("v")) return undefined;
  const version = tag.slice(1);
  return isStableSemver(version) ? version.split(".").map(Number) : undefined;
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
}

/** Stable `vX.Y.Z` tags, newest first, by numeric version rather than by the order git listed them. */
export function sortStableTags(tags: readonly TagRef[]): TagRef[] {
  return tags
    .map((tag) => ({ tag, parsed: parseStableTag(tag.name) }))
    .filter((entry): entry is { tag: TagRef; parsed: number[] } => entry.parsed !== undefined)
    .sort((a, b) => compareVersions(b.parsed, a.parsed))
    .map((entry) => entry.tag);
}

/** Matches `X.Y.Z-fix.N` where the base is a stable `X.Y.Z` and `N` >= 1. */
const FIX_VERSION_PATTERN = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-fix\.([1-9]\d*)$/;

export interface FixVersion {
  /** The stable base, e.g. `1.13.0`. */
  base: string;
  /** The fix counter, e.g. `1` for `1.13.0-fix.1`. */
  n: number;
}

export function parseFixVersion(version: string): FixVersion | undefined {
  const match = FIX_VERSION_PATTERN.exec(version);
  if (match === null) return undefined;
  return { base: match[1], n: Number(match[2]) };
}

/** `vX.Y.Z-fix.N` tags whose base is `base`, newest fix first. */
function sortFixTagsForBase(tags: readonly TagRef[], base: string): { tag: TagRef; n: number }[] {
  return tags
    .map((tag) => {
      if (!tag.name.startsWith("v")) return undefined;
      const parsed = parseFixVersion(tag.name.slice(1));
      return parsed !== undefined && parsed.base === base ? { tag, n: parsed.n } : undefined;
    })
    .filter((entry): entry is { tag: TagRef; n: number } => entry !== undefined)
    .sort((a, b) => b.n - a.n);
}

export function normalizeExpectedVersion(expectedVersion: string): string {
  const version = expectedVersion.trim().replace(/^v/, "");
  if (!isStableSemver(version)) {
    throw new Error(`Expected version must use the X.Y.Z format, got "${expectedVersion}".`);
  }
  return version;
}

export function bumpVersion(version: string, versionBump: VersionBump): string {
  if (!isStableSemver(version)) throw new Error(`Invalid stable version: ${version}`);
  const [major, minor, patch] = version.split(".").map(Number);
  switch (versionBump) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
  }
}

export function readVersionBump(value: string | undefined): VersionBump {
  if (value === "major" || value === "minor" || value === "patch") return value;
  throw new Error(`Unsupported version bump: "${value ?? ""}".`);
}

export function readReleaseChannel(value: string | undefined): ReleaseChannel {
  if (value === "stable" || value === "fix") return value;
  throw new Error(`Unsupported release channel: "${value ?? ""}".`);
}

/** Computes a `X.Y.Z-fix.N` fix release on top of the latest stable version. */
function computeFixReleaseVersion(input: ComputeReleaseVersionInput, stableTags: readonly TagRef[]): ReleaseVersion {
  const latestStable = stableTags[0];
  const defaultBase = latestStable === undefined ? "0.0.0" : latestStable.name.slice(1);

  const expected = input.expectedVersion.trim().replace(/^v/, "");
  let base = defaultBase;
  let explicitN: number | undefined;

  if (expected !== "") {
    const parsedFix = parseFixVersion(expected);
    if (parsedFix !== undefined) {
      base = parsedFix.base;
      explicitN = parsedFix.n;
    } else if (isStableSemver(expected)) {
      base = expected;
    } else {
      throw new Error(
        `Expected version must use the X.Y.Z or X.Y.Z-fix.N format, got "${input.expectedVersion}".`,
      );
    }
  }

  const fixTags = sortFixTagsForBase(input.tags, base);
  const latestFix = fixTags[0];

  // An explicit full fix version: refuse it only when its tag points elsewhere.
  if (explicitN !== undefined) {
    const version = `${base}-fix.${explicitN}`;
    const tagName = `v${version}`;
    const existing = fixTags.find((entry) => entry.n === explicitN);
    if (existing !== undefined && existing.tag.commit !== input.headCommit) {
      throw new Error(
        `Tag ${tagName} already exists at ${existing.tag.commit}, not at the release commit ${input.headCommit}. Pick another version.`,
      );
    }
    const previous = fixTags.find((entry) => entry.n < explicitN)?.tag.name ?? "";
    return { version, tagName, previousTag: previous, resumed: existing !== undefined, prerelease: true };
  }

  // The latest fix tag already sitting on the release commit means this commit
  // was released; re-running resumes that fix release rather than minting the next one.
  if (latestFix !== undefined && latestFix.tag.commit === input.headCommit) {
    return {
      version: `${base}-fix.${latestFix.n}`,
      tagName: latestFix.tag.name,
      previousTag: fixTags[1]?.tag.name ?? "",
      resumed: true,
      prerelease: true,
    };
  }

  const n = latestFix === undefined ? 1 : latestFix.n + 1;
  const version = `${base}-fix.${n}`;
  return {
    version,
    tagName: `v${version}`,
    previousTag: latestFix?.tag.name ?? "",
    resumed: false,
    prerelease: true,
  };
}

export function computeReleaseVersion(input: ComputeReleaseVersionInput): ReleaseVersion {
  const stableTags = sortStableTags(input.tags);
  if (input.channel === "fix") {
    return computeFixReleaseVersion(input, stableTags);
  }

  const latest = stableTags[0];

  if (input.expectedVersion.trim() !== "") {
    const version = normalizeExpectedVersion(input.expectedVersion);
    const tagName = `v${version}`;
    const existing = stableTags.find((tag) => tag.name === tagName);
    if (existing !== undefined && existing.commit !== input.headCommit) {
      throw new Error(
        `Tag ${tagName} already exists at ${existing.commit}, not at the release commit ${input.headCommit}. Pick another version.`,
      );
    }
    const previous = stableTags.find((tag) => tag.name !== tagName);
    return {
      version,
      tagName,
      previousTag: previous?.name ?? "",
      resumed: existing !== undefined,
      prerelease: false,
    };
  }

  // Auto-bump. The latest tag already sitting on the release commit means
  // this commit was released; re-running the workflow resumes that release
  // rather than minting a second version for the same code.
  if (latest !== undefined && latest.commit === input.headCommit) {
    return {
      version: latest.name.slice(1),
      tagName: latest.name,
      previousTag: stableTags[1]?.name ?? "",
      resumed: true,
      prerelease: false,
    };
  }

  const version = bumpVersion(latest === undefined ? "0.0.0" : latest.name.slice(1), input.versionBump);
  return { version, tagName: `v${version}`, previousTag: latest?.name ?? "", resumed: false, prerelease: false };
}

/** Parses `git for-each-ref --format='%(refname:strip=2) %(objectname) %(*objectname)'` output. */
export function parseTagRefs(output: string): TagRef[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      const [name, objectName, peeled] = line.split(/\s+/);
      // Annotated tags peel to the tagged commit; lightweight tags have no peel.
      return { name, commit: peeled === undefined || peeled === "" ? objectName : peeled };
    });
}

export function formatGitHubOutput(result: ReleaseVersion): string {
  return [
    `version=${result.version}`,
    `tag_name=${result.tagName}`,
    `previous_tag=${result.previousTag}`,
    `resumed=${result.resumed}`,
    `prerelease=${result.prerelease}`,
    "",
  ].join("\n");
}
