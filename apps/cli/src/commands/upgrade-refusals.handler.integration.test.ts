import { afterAll, describe, expect, test } from "bun:test";
import { pictureOf, setFolderMode } from "../adapters/host-files/_install-tree.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import {
  cleanUpWorld,
  NEWER,
  newHome,
  releaseServer,
  systemctlCalls,
  systemdStandIn,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * When `seatd upgrade` changes nothing: an archive that does not match its checksum, a folder it cannot write, a
 * release that is already installed, `--check`, and a rollback with nothing kept. Each leaves the installed folder
 * exactly as it was and restarts nothing.
 */

const REFUSED_EXIT = 4;
const READ_ONLY_FOLDER = 0o555;
const WRITABLE_FOLDER = 0o755;

afterAll(cleanUpWorld);

describe("a checksum that does not match", () => {
  test("is CHECKSUM_MISMATCH, and the folder is as it was", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER, isChecksumWrong: true });
    const systemd = await systemdStandIn(home);

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({ ok: false, error: "CHECKSUM_MISMATCH" });
    expect(String(done.reply.reason)).toContain("nothing was replaced");
    expect(pictureOf(installed)).toEqual(before);
    expect(await systemctlCalls(systemd.log)).toEqual([]);
  });
});

describe("a build that does not run here", () => {
  test("is RELEASE_INVALID with what it said, and the folder is as it was", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER, isBroken: true });
    const systemd = await systemdStandIn(home);

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({ ok: false, error: "RELEASE_INVALID" });
    expect(String(done.reply.reason)).toContain(
      "does not run here: it exited 1: version GLIBC_2.99 not found",
    );
    expect(pictureOf(installed)).toEqual(before);
    expect(await systemctlCalls(systemd.log)).toEqual([]);
  });
});

describe("a folder that cannot be written", () => {
  test("is NOT_WRITABLE before anything is downloaded, and is as it was", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base, asked } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home);
    setFolderMode(installed, READ_ONLY_FOLDER);
    let done: Awaited<ReturnType<typeof upgrade>>;
    try {
      done = await upgrade({ mode: { kind: "latest" }, home, installed, base, systemctl: systemd.folder });
    } finally {
      setFolderMode(installed, WRITABLE_FOLDER);
    }

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({ ok: false, error: "NOT_WRITABLE" });
    expect(pictureOf(installed)).toEqual(before);
    expect(asked).toEqual(["/releases/latest"]);
    expect(await systemctlCalls(systemd.log)).toEqual([]);
  });
});

describe("nothing to do", () => {
  test("a latest release that is the version installed changes nothing and exits 0", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base, asked } = await releaseServer(home, { latest: CLI_VERSION });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({
      ok: true,
      result: { changed: false, current: CLI_VERSION, target: CLI_VERSION },
    });
    expect(pictureOf(installed)).toEqual(before);
    expect(asked).toEqual(["/releases/latest"]);
  });
});

describe("--check", () => {
  test("--check says the latest is newer, fetching only that answer and changing nothing", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base, asked } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "check" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done).toEqual({
      exitCode: 0,
      reply: { ok: true, command: "upgrade", result: { current: CLI_VERSION, latest: NEWER, newer: true } },
    });
    expect(asked).toEqual(["/releases/latest"]);
    expect(pictureOf(installed)).toEqual(before);
  });
});

describe("--rollback with nothing kept", () => {
  test("--rollback with no build kept is NO_PREVIOUS_BUILD", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);

    const done = await upgrade({
      mode: { kind: "rollback" },
      home,
      installed,
      base: "http://127.0.0.1:9/unused",
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({ ok: false, error: "NO_PREVIOUS_BUILD" });
    expect(pictureOf(installed)).toEqual(before);
  });
});
