import { afterAll, describe, expect, test } from "bun:test";
import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import { makeInstalled, pictureOf } from "../adapters/host-files/_install-tree.ts";
import { writeDatabaseAt } from "../adapters/sqlite/_database-file.ts";
import { cutOffSwap } from "./_cut-off-swap.ts";
import {
  buildPicture,
  cleanUpWorld,
  installedBuild,
  keptAs,
  NEWER,
  newHome,
  OLD_BUILD,
  releaseServer,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * A change an earlier run left half done, as a kill or a power cut leaves it, settled by the next `seatd upgrade` of
 * any mode, `--check` included, the way the database allows: back to the old build while it opens the database; on to
 * the new build once a daemon of the new build, started from the half-placed folder (a reboot, a service restart),
 * moved the database past the old one; and neither way when neither build opens it. A run that settled one stops
 * there, reporting the version the folder holds, never the version of the seatd running it.
 */

const REFUSED_EXIT = 4;
/** The schema the old build opens, older than the new build's, as a release that added migrations. */
const OLD_OPENS = 10;
const PAST_BOTH: number = DATABASE_SCHEMA + 1;
/** A cut after the library and `seatd` were placed: the new seatd runs from the folder, beside old applets. */
const SEATD_PLACED = 2;

afterAll(cleanUpWorld);

describe("a change cut off over a database the old build opens", () => {
  test("is undone by --check: the old build back whole and the leftovers removed", async () => {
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
      result: {
        current: OLD_BUILD,
        latest: NEWER,
        newer: true,
        recovered: { action: "undone", from: OLD_BUILD, to: NEWER },
      },
    });
    expect(buildPicture(installed)).toEqual(before);
  });

  test("by a change asked for is undone, and the run stops, naming the version the folder holds, not its own", async () => {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    cutOffSwap(installed, { placed: SEATD_PLACED });
    const { base, asked } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "EARLIER_UPGRADE_SETTLED",
      reason: expect.stringContaining(`holds seatd ${OLD_BUILD}`),
      result: {
        changed: false,
        current: OLD_BUILD,
        recovered: { action: "undone", from: OLD_BUILD, to: NEWER },
      },
    });
    expect(buildPicture(installed)).toEqual(before);
    expect(asked).toEqual([]);
  });
});

describe("a change cut off after seatd was placed, and a daemon of the new build then migrated the database", () => {
  test("is finished by --check: the new build in place whole, the old one kept", async () => {
    const { home, installed, root } = newHome();
    const before = pictureOf(installed);
    cutOffSwap(installed, { placed: SEATD_PLACED, fromOpens: OLD_OPENS });
    writeDatabaseAt(`${root}/seatd.db`, DATABASE_SCHEMA);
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
      result: { current: NEWER, newer: false, recovered: { action: "finished", from: OLD_BUILD, to: NEWER } },
    });
    expect(buildPicture(installed)).toEqual({ ...installedBuild(NEWER), ...keptAs(before, OLD_OPENS) });
  });

  test("is finished by a change asked for, which stops there and says no service was restarted onto it", async () => {
    const { home, installed, root } = newHome();
    const before = pictureOf(installed);
    cutOffSwap(installed, { placed: SEATD_PLACED, fromOpens: OLD_OPENS });
    writeDatabaseAt(`${root}/seatd.db`, DATABASE_SCHEMA);
    const { base, asked } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "rollback" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      error: "EARLIER_UPGRADE_SETTLED",
      hint: expect.stringContaining("no service was restarted onto it"),
      result: { current: NEWER, recovered: { action: "finished" } },
    });
    expect(buildPicture(installed)).toEqual({ ...installedBuild(NEWER), ...keptAs(before, OLD_OPENS) });
    expect(asked).toEqual([]);
  });
});

describe("a change cut off over a database neither build opens", () => {
  test("is left as it is, its journal kept, and the run says where each build is", async () => {
    const { home, installed, root } = newHome();
    cutOffSwap(installed, { placed: SEATD_PLACED, fromOpens: OLD_OPENS });
    writeDatabaseAt(`${root}/seatd.db`, PAST_BOTH);
    const left = buildPicture(installed);
    const { base } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "check" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "INSTALL_INTERRUPTED",
      reason: expect.stringContaining(`which neither seatd ${OLD_BUILD} nor seatd ${NEWER} is known to open`),
      hint: expect.stringContaining("installed by hand"),
    });
    expect(buildPicture(installed)).toEqual(left);
  });
});
