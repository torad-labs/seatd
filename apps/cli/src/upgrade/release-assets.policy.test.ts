import { describe, expect, test } from "bun:test";
import {
  archiveOf,
  checksumOf,
  libraryNameOf,
  machinePlatformOf,
  releaseBaseOf,
  releaseFileUrl,
  releasePlatformOf,
  tagOfUrl,
} from "./release-assets.policy.ts";

/*
 * Finding a release's files as the release workflow publishes them: the archive named for this host, the checksum
 * sha256sums.txt gives that archive and no other, and the version GitHub's latest-release redirect names.
 */

/** A sha256 digest is 64 hex digits. */
const DIGEST_DIGITS = 64;
const DIGEST_A = "a".repeat(DIGEST_DIGITS);
const DIGEST_B = "b".repeat(DIGEST_DIGITS);

describe("the files of a release", () => {
  test("each host a release is built for has its archive, and other hosts have none", () => {
    expect(releasePlatformOf("linux", "x64")).toBe("linux-x86_64");
    expect(releasePlatformOf("linux", "arm64")).toBe("linux-aarch64");
    expect(releasePlatformOf("darwin", "arm64")).toBe("darwin-arm64");
    expect(releasePlatformOf("darwin", "x64")).toBe("darwin-x86_64");
    expect(releasePlatformOf("win32", "x64")).toBeUndefined();
    expect(archiveOf("0.2.0", "linux-x86_64")).toEqual({
      file: "seatd-0.2.0-linux-x86_64.tar.gz",
      folder: "seatd-0.2.0-linux-x86_64",
    });
    expect(libraryNameOf("darwin-arm64")).toBe("libseatd_screen.dylib");
    expect(libraryNameOf("linux-aarch64")).toBe("libseatd_screen.so");
  });

  test("an Intel build that Rosetta 2 translates is on a machine whose own archive is the arm64 one", () => {
    const intel = { platform: "darwin", arch: "x64" };
    expect(machinePlatformOf({ ...intel, isTranslated: true })).toBe("darwin-arm64");
    expect(machinePlatformOf({ ...intel, isTranslated: false })).toBe("darwin-x86_64");
    expect(machinePlatformOf({ platform: "linux", arch: "x64", isTranslated: false })).toBe("linux-x86_64");
  });

  test("files are under the base GitHub serves, or the one SEATD_RELEASE_URL names", () => {
    const github = releaseBaseOf({});
    expect(github).toEqual({ ok: true, value: "https://github.com/torad-labs/seatd/releases" });
    expect(
      releaseFileUrl("https://github.com/torad-labs/seatd/releases", {
        version: "0.2.0",
        file: "sha256sums.txt",
      }),
    ).toBe("https://github.com/torad-labs/seatd/releases/download/v0.2.0/sha256sums.txt");
    expect(
      releaseBaseOf(Object.fromEntries([["SEATD_RELEASE_URL", "https://mirror.example/seatd/"]])),
    ).toEqual({
      ok: true,
      value: "https://mirror.example/seatd",
    });
    expect(releaseBaseOf(Object.fromEntries([["SEATD_RELEASE_URL", ""]]))).toEqual(github);
  });
});

describe("where releases are fetched from", () => {
  test("plain http is refused, except from this machine, where a test serves its own release", () => {
    const named = (url: string): ReturnType<typeof releaseBaseOf> =>
      releaseBaseOf(Object.fromEntries([["SEATD_RELEASE_URL", url]]));
    expect(named("http://mirror.example/seatd")).toMatchObject({
      ok: false,
      error: expect.stringContaining("not https"),
    });
    expect(named("ftp://mirror.example/seatd")).toMatchObject({ ok: false });
    expect(named("not a url")).toMatchObject({ ok: false, error: expect.stringContaining("not a URL") });
    expect(named("http://127.0.0.1:9/mirror/")).toEqual({ ok: true, value: "http://127.0.0.1:9/mirror" });
    expect(named("http://localhost:9/mirror")).toEqual({ ok: true, value: "http://localhost:9/mirror" });
    expect(named("http://[::1]:9/mirror")).toEqual({ ok: true, value: "http://[::1]:9/mirror" });
    expect(named("http://127.0.0.1.example/mirror")).toMatchObject({ ok: false });
  });

  test("a checksum is the one listed for that exact file, in either of sha256sum's modes", () => {
    const sums = [
      `${DIGEST_A}  seatd-pipe-0.2.0-linux-x86_64.tar.gz`,
      `${DIGEST_B} *seatd-0.2.0-linux-x86_64.tar.gz`,
      "",
    ].join("\n");
    expect(checksumOf(sums, "seatd-0.2.0-linux-x86_64.tar.gz")).toBe(DIGEST_B);
    expect(checksumOf(sums, "seatd-pipe-0.2.0-linux-x86_64.tar.gz")).toBe(DIGEST_A);
    expect(checksumOf(sums, "seatd-0.2.0-linux-aarch64.tar.gz")).toBeUndefined();
    expect(
      checksumOf(`${DIGEST_A}  seatd-0.2.0-linux-x86_64.tar.gz.extra`, "seatd-0.2.0-linux-x86_64.tar.gz"),
    ).toBe(undefined);
  });

  test("the latest release is the tag its page's address names", () => {
    expect(tagOfUrl("https://github.com/torad-labs/seatd/releases/tag/v0.2.0")).toBe("v0.2.0");
    expect(tagOfUrl("http://127.0.0.1:4000/releases/tag/v1.0.0-rc.1/")).toBe("v1.0.0-rc.1");
    expect(tagOfUrl("https://github.com/torad-labs/seatd/releases")).toBeUndefined();
  });
});
