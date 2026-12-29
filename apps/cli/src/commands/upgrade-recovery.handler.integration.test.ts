import { afterAll, expect, test } from "bun:test";
import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import { appletLink, makeInstalled, pictureOf } from "../adapters/host-files/_install-tree.ts";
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

test("undo reports broken original links, clears the journal and lets the next upgrade repair them", async () => {
  const { home, installed } = newHome();
  appletLink(installed, "seatd-holder", "holder.old");
  appletLink(installed, "seatd-pipe", "pipe.old");
  const before = buildPicture(installed);
  cutOffSwap(installed, { placed: Object.keys(before).length });
  const { base } = await releaseServer(home, { latest: NEWER });
  const input = { mode: { kind: "latest" }, home, installed, base, systemctl: `${home}/nowhere` } as const;
  const undone = await upgrade(input);
  expect(undone.reply.error).toBe("EARLIER_UPGRADE_SETTLED");
  expect(undone.reply.reason).toContain("holder.old");
  expect(undone.reply.reason).toContain("pipe.old");
  expect(buildPicture(installed)).toEqual(before);
  expect((await upgrade(input)).exitCode).toBe(0);
  expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
});

test("over a compatible database check and upgrade both undo a cut; only check reads the release", async () => {
  const recovered = { action: "undone", from: OLD_BUILD, to: NEWER };
  for (const [kind, placed, requests, expected] of [
    [
      "check",
      SEATD_PLACED + 1,
      ["/releases/latest"],
      {
        exitCode: 0,
        reply: { ok: true, result: { current: OLD_BUILD, latest: NEWER, newer: true, recovered } },
      },
    ],
    [
      "latest",
      SEATD_PLACED,
      [],
      {
        exitCode: REFUSED_EXIT,
        reply: {
          ok: false,
          error: "EARLIER_UPGRADE_SETTLED",
          reason: expect.stringContaining(`holds seatd ${OLD_BUILD}`),
          result: { changed: false, current: OLD_BUILD, recovered },
        },
      },
    ],
  ] as const) {
    const { home, installed } = newHome();
    const before = pictureOf(installed);
    cutOffSwap(installed, { placed });
    makeInstalled(`${installed}/.seatd-upgrade-stale`, { executable: "left by a killed run", library: "" });
    const { base, asked } = await releaseServer(home, { latest: NEWER });
    const done = await upgrade({ mode: { kind }, home, installed, base, systemctl: `${home}/nowhere` });
    expect(done, kind).toMatchObject(expected);
    expect(buildPicture(installed), kind).toEqual(before);
    expect(asked, kind).toEqual([...requests]);
  }
});

test("check leaves an incompatible swap intact until the database is restored to the new build's schema", async () => {
  const { home, installed, root } = newHome();
  const before = pictureOf(installed);
  cutOffSwap(installed, { placed: SEATD_PLACED, fromOpens: OLD_OPENS });
  const left = buildPicture(installed);
  const { base, asked } = await releaseServer(home, { latest: NEWER });
  const input = { mode: { kind: "check" }, home, installed, base, systemctl: `${home}/nowhere` } as const;
  writeDatabaseAt(`${root}/seatd.db`, PAST_BOTH);
  const blocked = await upgrade(input);
  expect(blocked.exitCode).toBe(REFUSED_EXIT);
  expect(blocked.reply).toMatchObject({
    ok: false,
    error: "INSTALL_INTERRUPTED",
    reason: expect.stringContaining(`which neither seatd ${OLD_BUILD} nor seatd ${NEWER} is known to open`),
    hint: expect.stringContaining("installed by hand"),
  });
  expect(buildPicture(installed)).toEqual(left);
  expect(asked).toEqual(["/releases/latest"]);

  writeDatabaseAt(`${root}/seatd.db`, DATABASE_SCHEMA);
  const done = await upgrade(input);
  expect(done).toMatchObject({
    exitCode: 0,
    reply: {
      ok: true,
      result: {
        current: NEWER,
        newer: false,
        recovered: { action: "finished", from: OLD_BUILD, to: NEWER },
      },
    },
  });
  expect(buildPicture(installed)).toEqual({ ...installedBuild(NEWER), ...keptAs(before, OLD_OPENS) });
  expect(asked).toEqual(["/releases/latest", "/releases/latest"]);
});

test("forward recovery keeps the journal until a broken placed link works", async () => {
  const { home, installed, root } = newHome();
  cutOffSwap(installed, { placed: Object.keys(pictureOf(installed)).length, fromOpens: OLD_OPENS });
  appletLink(installed, "seatd-pipe", "pipe.old");
  writeDatabaseAt(`${root}/seatd.db`, DATABASE_SCHEMA);
  const { base } = await releaseServer(home, { latest: NEWER });
  const input = { mode: { kind: "check" }, home, installed, base, systemctl: `${home}/nowhere` } as const;
  expect((await upgrade(input)).reply).toMatchObject({
    error: "INSTALL_INTERRUPTED",
    reason: expect.stringContaining("pipe.old"),
  });
  appletLink(installed, "seatd-pipe", "seatd");
  expect((await upgrade(input)).reply).toMatchObject({
    ok: true,
    result: { recovered: { action: "finished" } },
  });
});

test("rollback after migration finishes the new install and keeps the old one without a restart", async () => {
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
  expect(done).toMatchObject({
    exitCode: REFUSED_EXIT,
    reply: {
      error: "EARLIER_UPGRADE_SETTLED",
      hint: expect.stringContaining("no service was restarted onto it"),
      result: { current: NEWER, recovered: { action: "finished", from: OLD_BUILD, to: NEWER } },
    },
  });
  expect(buildPicture(installed)).toEqual({ ...installedBuild(NEWER), ...keptAs(before, OLD_OPENS) });
  expect(asked).toEqual([]);
});
