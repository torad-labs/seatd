import { describe, expect, test } from "bun:test";
import {
  type BuildIdentity,
  type BuiltIdentity,
  buildIdentityWire,
  compareBuilds,
  describeBuild,
  describePeerBuild,
  isVersionAsked,
  ownBuildIdentity,
  readBuildIdentity,
  shortCommit,
  starterBuildEntry,
  starterMismatch,
  versionText,
} from "./build-identity.ts";
import { SEATD_VARIABLE } from "./seatd-variables.ts";

/*
 * One build identity, said the same way by every program and passed between every pair that must match: how a peer's is read, how two
 * compare, how they are put in words, and how a program started by another says that the two are different builds.
 */

const BUILT: BuiltIdentity = {
  kind: "built",
  version: "0.2.0",
  commit: "a054e54",
  dirty: false,
  bun: "1.4.5",
  id: "one",
};
const SOURCE: BuildIdentity = { kind: "source", bun: "1.4.5" };
/** The hex digits of a whole SHA-1 commit. */
const SHA1_HEX_LENGTH = 40;
/** A whole commit, as a release and a local build both write one. */
const WHOLE_COMMIT = "a054e54".padEnd(SHA1_HEX_LENGTH, "0");

/** What a peer may send in a build's place, none of which is one. */
const UNREADABLE: readonly [string, Parameters<typeof readBuildIdentity>[0]][] = [
  ["nothing, as an older peer sends", undefined],
  ["a version alone", "0.2.0"],
  ["a kind this build does not know", { kind: "signed", bun: "1.4.5" }],
  ["a build with no Bun", { kind: "built", version: "0.2.0", commit: null, dirty: null, id: "x" }],
  ["a build whose dirty flag is a word", { ...buildIdentityWire(BUILT), dirty: "yes" }],
];

/** Pairs of builds, and how they compare either way round. */
const COMPARISONS: readonly [string, BuildIdentity, BuildIdentity, ReturnType<typeof compareBuilds>][] = [
  ["one build's programs", BUILT, BUILT, { kind: "same" }],
  [
    "two builds of one clean commit, as a release's two archives",
    BUILT,
    { ...BUILT, id: "other" },
    { kind: "same" },
  ],
  [
    "two builds of one changed tree",
    { ...BUILT, dirty: true },
    { ...BUILT, dirty: true, id: "other" },
    { kind: "different", differences: ["build"] },
  ],
  [
    "two builds of no known commit",
    { ...BUILT, commit: null, dirty: null },
    { ...BUILT, commit: null, dirty: null, id: "other" },
    { kind: "different", differences: ["build"] },
  ],
  [
    "an older release",
    BUILT,
    { ...BUILT, version: "0.1.1", commit: "74dc550", id: "old" },
    { kind: "different", differences: ["version", "commit"] },
  ],
  [
    "one commit with and without changes",
    BUILT,
    { ...BUILT, dirty: true, id: "other" },
    { kind: "different", differences: ["dirty"] },
  ],
  [
    "one commit on another Bun",
    BUILT,
    { ...BUILT, bun: "1.4.6", id: "other" },
    {
      kind: "different",
      differences: ["bun"],
    },
  ],
  ["a run from source", BUILT, SOURCE, { kind: "source" }],
];

describe("reading a peer's build", () => {
  test("a build and a run from source read back as they were sent", () => {
    expect(readBuildIdentity(buildIdentityWire(BUILT))).toEqual(BUILT);
    expect(readBuildIdentity(buildIdentityWire(SOURCE))).toEqual(SOURCE);
    expect(readBuildIdentity({ ...buildIdentityWire(BUILT), commit: null, dirty: null })).toEqual({
      ...BUILT,
      commit: null,
      dirty: null,
    });
  });

  for (const [what, value] of UNREADABLE) {
    test(`${what} is no build, never a guess`, () => {
      expect(readBuildIdentity(value)).toBeUndefined();
    });
  }

  test("a program run from source, with no build written in, says so", () => {
    expect(ownBuildIdentity("1.4.5")).toEqual(SOURCE);
  });
});

describe("comparing two builds", () => {
  for (const [what, left, right, expected] of COMPARISONS) {
    test(`${what}`, () => {
      expect(compareBuilds(left, right)).toEqual(expected);
      expect(compareBuilds(right, left)).toEqual(expected);
    });
  }
});

describe("a build in words", () => {
  test("shows the first seven characters of its commit, and two builds of one clean commit compare whole", () => {
    const release: BuiltIdentity = { ...BUILT, commit: WHOLE_COMMIT, id: "release" };
    const local: BuiltIdentity = { ...BUILT, commit: WHOLE_COMMIT, id: "local" };

    expect(shortCommit(WHOLE_COMMIT)).toBe("a054e54");
    expect(describeBuild(release)).toBe("0.2.0 (a054e54, Bun 1.4.5, build release)");
    expect(compareBuilds(release, local)).toEqual({ kind: "same" });
    expect(compareBuilds(release, { ...local, commit: `${WHOLE_COMMIT.slice(0, -1)}1` })).toEqual({
      kind: "different",
      differences: ["commit"],
    });
  });

  test("names the version, the commit and any changes beyond it, the Bun and the build", () => {
    expect(describeBuild(BUILT)).toBe("0.2.0 (a054e54, Bun 1.4.5, build one)");
    expect(describeBuild({ ...BUILT, dirty: true })).toBe(
      "0.2.0 (a054e54 with uncommitted changes, Bun 1.4.5, build one)",
    );
    expect(describeBuild({ ...BUILT, commit: null, dirty: null })).toBe(
      "0.2.0 (no commit, Bun 1.4.5, build one)",
    );
    expect(describeBuild(SOURCE)).toBe("from source (Bun 1.4.5)");
    expect(describePeerBuild(undefined)).toBe("an older build, which names none");
    expect(describePeerBuild(null)).toBe("an older build, which names none");
  });

  test("--version prints the version alone first, as scripts read it, then the build", () => {
    expect(isVersionAsked(["--version"])).toBe(true);
    expect(isVersionAsked(["--version", "x"])).toBe(false);
    expect(isVersionAsked([])).toBe(false);
    expect(versionText(BUILT, "9.9.9")).toBe(`0.2.0\n${describeBuild(BUILT)}\n`);
    expect(versionText(SOURCE, "0.2.0")).toBe("0.2.0\nfrom source (Bun 1.4.5)\n");
    expect(versionText(SOURCE, undefined)).toBe("from source (Bun 1.4.5)\n");
  });
});

describe("a program another seatd program started", () => {
  const [variable, given] = starterBuildEntry({ ...BUILT, version: "0.1.1", commit: "74dc550", id: "old" });

  test("names both builds when an install replaced it while its starter ran", () => {
    expect(variable).toBe(SEATD_VARIABLE.starterBuild.current);
    expect(starterMismatch({ program: "seatd-pipe --agy", own: BUILT, given })).toBe(
      "seatd-pipe --agy is 0.2.0 (a054e54, Bun 1.4.5, build one), and the seatd program that started it is " +
        "0.1.1 (74dc550, Bun 1.4.5, build old): two builds of seatd run together, as when one was installed while " +
        "the other ran",
    );
  });

  test("says nothing for one build, a run from source, a starter that named none, or one it cannot read", () => {
    const [, same] = starterBuildEntry(BUILT);
    expect(starterMismatch({ program: "p", own: BUILT, given: same })).toBeUndefined();
    expect(starterMismatch({ program: "p", own: SOURCE, given })).toBeUndefined();
    expect(starterMismatch({ program: "p", own: BUILT, given: undefined })).toBeUndefined();
    expect(starterMismatch({ program: "p", own: BUILT, given: "{not json" })).toBeUndefined();
  });
});
