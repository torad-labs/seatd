import { describe, expect, test } from "bun:test";
import {
  compareReleaseVersions,
  parseReleaseVersion,
  type ReleaseVersion,
} from "./release-version.policy.ts";

/*
 * Which of two release versions is newer, as semantic versioning orders them: `seatd upgrade` moves only to a newer
 * one unless told a version, and the bump script never names a build with a version already used.
 */

function version(text: string): ReleaseVersion {
  const parsed = parseReleaseVersion(text);
  if (parsed === undefined) {
    throw new Error(`${text} is not a release version`);
  }
  return parsed;
}

describe("reading a version", () => {
  test("a tag's leading v is dropped, and the version keeps its own spelling", () => {
    expect(parseReleaseVersion("v0.2.0")).toEqual({
      text: "0.2.0",
      major: 0,
      minor: 2,
      patch: 0,
      prerelease: [],
    });
    expect(parseReleaseVersion("1.0.0-rc.1")?.prerelease).toEqual(["rc", "1"]);
  });

  test.each(["", "0.1", "01.0.0", "0.1.0.1", "latest", "0.1.0-", "v", "0.1.0+build"])(
    "%p names no release version",
    (text) => {
      expect(parseReleaseVersion(text)).toBeUndefined();
    },
  );
});

describe("ordering versions", () => {
  test("each list is in order, every earlier one before every later one", () => {
    const ordered = [
      "0.1.0",
      "0.1.1",
      "0.2.0",
      "0.10.0",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (const [index, earlier] of ordered.entries()) {
      for (const later of ordered.slice(index + 1)) {
        expect([earlier, later, compareReleaseVersions(version(earlier), version(later))]).toEqual([
          earlier,
          later,
          -1,
        ]);
        expect(compareReleaseVersions(version(later), version(earlier))).toBe(1);
      }
      expect(compareReleaseVersions(version(earlier), version(`v${earlier}`))).toBe(0);
    }
  });
});
