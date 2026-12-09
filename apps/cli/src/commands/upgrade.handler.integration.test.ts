import { afterAll, describe, expect, test } from "bun:test";
import { makeInstalled, pictureOf } from "../adapters/host-files/_install-tree.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import { systemdStandIn } from "./_systemd-stand-in.ts";
import {
  buildPicture,
  cleanUpWorld,
  cutOffSwap,
  installedBuild,
  keptAs,
  NEWER,
  newHome,
  OLD_BUILD,
  RELEASE_SAYS,
  releaseServer,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * `seatd upgrade` moving an installed folder to a newer release and back, against a release served over HTTP from
 * this test (_upgrade-world.ts). What is checked is the folder itself before and after: the new build whole, the old
 * one kept whole, unit files and notices left in the archive, and what the release itself is made of installed.
 */

afterAll(cleanUpWorld);

describe("upgrading to the latest release", () => {
  test("swaps the build in, keeps the old one whole, turns a copied applet into a link, and leaves units in the archive", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home, { runs: installed });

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
      result: {
        changed: true,
        action: "upgraded",
        from: CLI_VERSION,
        to: NEWER,
        folder: installed,
        recovered: null,
      },
    });
    expect(done.reply.result).toMatchObject({
      replaced: expect.arrayContaining([{ name: "seatd-holder", was: "file", target: null }]),
    });
    expect(buildPicture(installed)).toEqual({ ...installedBuild(NEWER), ...keptAs(before) });
  });

  test("a release that adds an applet installs it, as the release lays it out, not as this seatd knows them", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER, extraApplets: ["seatd-relay"] });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(0);
    expect(buildPicture(installed)).toEqual({
      ...installedBuild(NEWER),
      "/seatd-relay": "link -> seatd",
      ...keptAs(before),
    });
  });
});

describe("--rollback after an upgrade", () => {
  test("puts back the build the upgrade replaced, copies and all, and keeps the upgraded one in its place", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER });
    await upgrade({ mode: { kind: "latest" }, home, installed, base, systemctl: `${home}/nowhere` });

    const done = await upgrade({
      mode: { kind: "rollback" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(0);
    expect(done.reply).toMatchObject({
      ok: true,
      result: { changed: true, action: "rolledBack", to: OLD_BUILD },
    });
    expect(buildPicture(installed)).toEqual({ ...before, ...keptAs(installedBuild(NEWER, RELEASE_SAYS)) });
  });

  test("a second rollback undoes the first", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });
    await upgrade({ mode: { kind: "latest" }, home, installed, base, systemctl: `${home}/nowhere` });
    const upgraded = buildPicture(installed);
    await upgrade({ mode: { kind: "rollback" }, home, installed, base, systemctl: `${home}/nowhere` });

    const done = await upgrade({
      mode: { kind: "rollback" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.reply).toMatchObject({ ok: true, result: { action: "rolledBack", to: NEWER } });
    expect(buildPicture(installed)).toEqual(upgraded);
  });
});

describe("a change an earlier run left half done", () => {
  test("is settled by the next run of any mode, even --check: the old build back whole and its leftovers removed", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    cutOffSwap(installed, { placed: 3 });
    makeInstalled(`${installed}/.seatd-upgrade-stale`, { executable: "left by a killed run", library: "" });
    const { base } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "check" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.reply).toMatchObject({
      ok: true,
      result: { latest: NEWER, recovered: { action: "undone", from: OLD_BUILD, to: NEWER } },
    });
    expect(buildPicture(installed)).toEqual(before);
  });
});
