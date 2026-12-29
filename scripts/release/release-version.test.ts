import { describe, expect, it } from "vitest";
import {
  bumpVersion,
  computeReleaseVersion,
  formatGitHubOutput,
  normalizeExpectedVersion,
  parseFixVersion,
  parseTagRefs,
  readReleaseChannel,
  sortStableTags,
} from "./release-version.ts";

const head = "aaaa";
const tags = [
  { name: "v1.4.1", commit: "1141" },
  { name: "v1.6.0", commit: "1160" },
  { name: "v1.5.0", commit: "1150" },
  { name: "v1.10.0-rc.1", commit: "rc" },
  { name: "v1.10.0", commit: "1110" },
];

describe("sortStableTags", () => {
  it("orders numerically, newest first, and drops prereleases", () => {
    expect(sortStableTags(tags).map((tag) => tag.name)).toEqual(["v1.10.0", "v1.6.0", "v1.5.0", "v1.4.1"]);
  });
});

describe("bumpVersion", () => {
  it("bumps each segment and resets the lower ones", () => {
    expect(bumpVersion("1.6.3", "patch")).toBe("1.6.4");
    expect(bumpVersion("1.6.3", "minor")).toBe("1.7.0");
    expect(bumpVersion("1.6.3", "major")).toBe("2.0.0");
  });
});

describe("normalizeExpectedVersion", () => {
  it("strips a leading v and rejects anything but X.Y.Z", () => {
    expect(normalizeExpectedVersion("v2.0.0")).toBe("2.0.0");
    expect(normalizeExpectedVersion(" 2.0.1 ")).toBe("2.0.1");
    expect(() => normalizeExpectedVersion("2.0")).toThrow(/X\.Y\.Z/);
    expect(() => normalizeExpectedVersion("2.0.0-beta.1")).toThrow(/X\.Y\.Z/);
    expect(() => normalizeExpectedVersion("2.01.0")).toThrow(/X\.Y\.Z/);
  });
});

describe("parseFixVersion", () => {
  it("parses X.Y.Z-fix.N and rejects other shapes", () => {
    expect(parseFixVersion("1.13.0-fix.1")).toEqual({ base: "1.13.0", n: 1 });
    expect(parseFixVersion("1.13.0-fix.9")).toEqual({ base: "1.13.0", n: 9 });
    expect(parseFixVersion("1.13.0")).toBeUndefined();
    expect(parseFixVersion("1.13.0-rc.1")).toBeUndefined();
    expect(parseFixVersion("1.13.0-fix.0")).toBeUndefined();
    expect(parseFixVersion("1.13.0-fix.01")).toBeUndefined();
  });
});

describe("readReleaseChannel", () => {
  it("accepts only stable and fix", () => {
    expect(readReleaseChannel("stable")).toBe("stable");
    expect(readReleaseChannel("fix")).toBe("fix");
    expect(() => readReleaseChannel("dev")).toThrow(/channel/);
    expect(() => readReleaseChannel(undefined)).toThrow(/channel/);
  });
});

describe("computeReleaseVersion (stable)", () => {
  it("bumps the latest stable tag by default", () => {
    expect(
      computeReleaseVersion({ expectedVersion: "", versionBump: "patch", channel: "stable", tags, headCommit: head }),
    ).toEqual({
      version: "1.10.1",
      tagName: "v1.10.1",
      previousTag: "v1.10.0",
      resumed: false,
      prerelease: false,
    });
  });

  it("starts at 0.0.0 when no stable tag exists", () => {
    const result = computeReleaseVersion({
      expectedVersion: "",
      versionBump: "minor",
      channel: "stable",
      tags: [],
      headCommit: head,
    });
    expect(result).toEqual({ version: "0.1.0", tagName: "v0.1.0", previousTag: "", resumed: false, prerelease: false });
  });

  it("resumes the latest release when its tag already points at the release commit", () => {
    const released = [...tags, { name: "v1.11.0", commit: head }];
    const result = computeReleaseVersion({
      expectedVersion: "",
      versionBump: "patch",
      channel: "stable",
      tags: released,
      headCommit: head,
    });
    expect(result).toEqual({
      version: "1.11.0",
      tagName: "v1.11.0",
      previousTag: "v1.10.0",
      resumed: true,
      prerelease: false,
    });
  });

  it("uses an explicit version and reports the previous tag", () => {
    const result = computeReleaseVersion({
      expectedVersion: "v2.0.0",
      versionBump: "patch",
      channel: "stable",
      tags,
      headCommit: head,
    });
    expect(result).toEqual({
      version: "2.0.0",
      tagName: "v2.0.0",
      previousTag: "v1.10.0",
      resumed: false,
      prerelease: false,
    });
  });

  it("resumes an explicit version whose tag is at the release commit", () => {
    const released = [...tags, { name: "v1.6.1", commit: head }];
    const result = computeReleaseVersion({
      expectedVersion: "1.6.1",
      versionBump: "patch",
      channel: "stable",
      tags: released,
      headCommit: head,
    });
    expect(result).toEqual({
      version: "1.6.1",
      tagName: "v1.6.1",
      previousTag: "v1.10.0",
      resumed: true,
      prerelease: false,
    });
  });

  it("refuses an explicit version whose tag points elsewhere", () => {
    expect(() =>
      computeReleaseVersion({
        expectedVersion: "1.6.0",
        versionBump: "patch",
        channel: "stable",
        tags,
        headCommit: head,
      }),
    ).toThrow(/v1\.6\.0 already exists at 1160/);
  });
});

describe("computeReleaseVersion (fix)", () => {
  const fixTags = [
    ...tags,
    { name: "v1.9.0-fix.5", commit: "1905" },
    { name: "v1.10.0-fix.1", commit: "1011" },
    { name: "v1.10.0-fix.3", commit: "1013" },
  ];

  it("cuts the first fix release on top of the latest stable version", () => {
    const result = computeReleaseVersion({
      expectedVersion: "",
      versionBump: "patch",
      channel: "fix",
      tags,
      headCommit: head,
    });
    expect(result).toEqual({
      version: "1.10.0-fix.1",
      tagName: "v1.10.0-fix.1",
      previousTag: "",
      resumed: false,
      prerelease: true,
    });
  });

  it("increments past the latest fix for the same base and ignores other bases", () => {
    const result = computeReleaseVersion({
      expectedVersion: "",
      versionBump: "patch",
      channel: "fix",
      tags: fixTags,
      headCommit: head,
    });
    expect(result).toEqual({
      version: "1.10.0-fix.4",
      tagName: "v1.10.0-fix.4",
      previousTag: "v1.10.0-fix.3",
      resumed: false,
      prerelease: true,
    });
  });

  it("resumes the latest fix release when its tag points at the release commit", () => {
    const released = [...fixTags, { name: "v1.10.0-fix.4", commit: head }];
    const result = computeReleaseVersion({
      expectedVersion: "",
      versionBump: "patch",
      channel: "fix",
      tags: released,
      headCommit: head,
    });
    expect(result).toEqual({
      version: "1.10.0-fix.4",
      tagName: "v1.10.0-fix.4",
      previousTag: "v1.10.0-fix.3",
      resumed: true,
      prerelease: true,
    });
  });

  it("uses an explicit full fix version", () => {
    const result = computeReleaseVersion({
      expectedVersion: "v1.10.0-fix.2",
      versionBump: "patch",
      channel: "fix",
      tags: fixTags,
      headCommit: head,
    });
    expect(result).toEqual({
      version: "1.10.0-fix.2",
      tagName: "v1.10.0-fix.2",
      previousTag: "v1.10.0-fix.1",
      resumed: false,
      prerelease: true,
    });
  });

  it("refuses an explicit fix version whose tag points elsewhere", () => {
    expect(() =>
      computeReleaseVersion({
        expectedVersion: "1.10.0-fix.3",
        versionBump: "patch",
        channel: "fix",
        tags: fixTags,
        headCommit: head,
      }),
    ).toThrow(/v1\.10\.0-fix\.3 already exists at 1013/);
  });

  it("uses an explicit stable base to start a fix line", () => {
    const result = computeReleaseVersion({
      expectedVersion: "1.9.0",
      versionBump: "patch",
      channel: "fix",
      tags: fixTags,
      headCommit: head,
    });
    expect(result).toEqual({
      version: "1.9.0-fix.6",
      tagName: "v1.9.0-fix.6",
      previousTag: "v1.9.0-fix.5",
      resumed: false,
      prerelease: true,
    });
  });

  it("rejects an expected version that is neither X.Y.Z nor X.Y.Z-fix.N", () => {
    expect(() =>
      computeReleaseVersion({ expectedVersion: "dev", versionBump: "patch", channel: "fix", tags, headCommit: head }),
    ).toThrow(/X\.Y\.Z/);
  });
});

describe("parseTagRefs", () => {
  it("peels annotated tags and keeps lightweight tags as they are", () => {
    const refs = parseTagRefs(["v1.0.0 tagobj commitA", "v1.0.1 commitB ", ""].join("\n"));
    expect(refs).toEqual([
      { name: "v1.0.0", commit: "commitA" },
      { name: "v1.0.1", commit: "commitB" },
    ]);
  });
});

describe("formatGitHubOutput", () => {
  it("writes one key per line for GITHUB_OUTPUT", () => {
    expect(
      formatGitHubOutput({ version: "1.0.0", tagName: "v1.0.0", previousTag: "", resumed: false, prerelease: false }),
    ).toBe("version=1.0.0\ntag_name=v1.0.0\nprevious_tag=\nresumed=false\nprerelease=false\n");
  });
});
