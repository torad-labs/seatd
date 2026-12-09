import { afterAll, describe, expect, test } from "bun:test";
import { pictureOf } from "../adapters/host-files/_install-tree.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import {
  cleanUpWorld,
  installedBuild,
  keptAs,
  NEWER,
  newHome,
  OLD_BUILD,
  releaseServer,
  systemctlCalls,
  systemdStandIn,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * `seatd upgrade` moving an installed folder to a newer release and back, against a release served over HTTP from
 * this test (_upgrade-world.ts). What is checked is the folder itself before and after, and what systemctl was asked:
 * the holder is never restarted, and unit files never leave the archive.
 */

const REFUSED_EXIT = 4;

afterAll(cleanUpWorld);

describe("upgrading to the latest release", () => {
  test("swaps the build in, keeps the old one whole, turns a copied applet into a link, and leaves units in the archive", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home);

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({
      ok: true,
      result: { changed: true, action: "upgraded", from: CLI_VERSION, to: NEWER, folder: installed },
    });
    expect(done.reply.result).toMatchObject({
      replaced: expect.arrayContaining([{ name: "seatd-holder", was: "file", target: null }]),
    });
    expect(pictureOf(installed)).toEqual({ ...installedBuild(NEWER), ...keptAs(before) });
  });
});

describe("the services an upgrade restarts", () => {
  test("only the running daemon units are restarted, the daemon first; the holder is never asked about", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home);

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.reply.result).toMatchObject({
      units: [
        { unit: "seatd.service", outcome: "restarted", reason: null },
        { unit: "seatd-agy-mirror.service", outcome: "notActive", reason: null },
        { unit: "seatd-web.service", outcome: "restarted", reason: null },
      ],
      holder: "not restarted",
    });
    expect(await systemctlCalls(systemd.log)).toEqual([
      "--user is-active --quiet seatd.service",
      "--user restart seatd.service",
      "--user is-active --quiet seatd-agy-mirror.service",
      "--user is-active --quiet seatd-web.service",
      "--user restart seatd-web.service",
    ]);
  });
});

describe("a restart that fails", () => {
  test("a running unit that does not restart is exit 4 RESTART_FAILED, with the build replaced and the reason", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home, "seatd.service");

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    const failed = { unit: "seatd.service", outcome: "failed", reason: "Job for seatd.service failed." };
    expect(done.reply).toMatchObject({
      ok: false,
      error: "RESTART_FAILED",
      result: { changed: true, to: NEWER, units: expect.arrayContaining([failed]) },
    });
    expect(pictureOf(installed)).toMatchObject(installedBuild(NEWER));
  });
});

describe("a host with no systemd", () => {
  test("with no systemctl, the files are replaced and no unit is named", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({ ok: true, result: { changed: true, to: NEWER, units: null } });
    expect(pictureOf(installed)).toMatchObject(installedBuild(NEWER));
  });
});

describe("--rollback after an upgrade", () => {
  test("puts back the build the upgrade replaced, copies and all, and keeps the upgraded one in its place", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home);
    await upgrade({ mode: { kind: "latest" }, home, installed, base, systemctl: systemd.folder });

    const done = await upgrade({
      mode: { kind: "rollback" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({
      ok: true,
      result: { changed: true, action: "rolledBack", to: OLD_BUILD },
    });
    expect(pictureOf(installed)).toEqual({ ...before, ...keptAs(installedBuild(NEWER)) });
  });
});
