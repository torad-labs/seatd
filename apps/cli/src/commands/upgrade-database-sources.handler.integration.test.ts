import { afterAll, describe, expect, test } from "bun:test";
import { pictureOf } from "../adapters/host-files/_install-tree.ts";
import { writeDatabaseAt } from "../adapters/sqlite/_database-file.ts";
import { seatdProgram } from "./_seatd-processes.ts";
import { systemdStandIn } from "./_systemd-stand-in.ts";
import {
  buildPicture,
  cleanUpWorld,
  installedBuild,
  NEWER,
  newHome,
  releaseServer,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * Where `seatd upgrade` looks for the database a change must not strand, beyond this shell's root: only a daemon holds
 * seatd.db open, so only a daemon's open files are read, and a daemon not running now is found by the root its unit
 * names.
 */

const REFUSED_EXIT = 4;
const OLDER_SCHEMA = 10;
const DATABASE_AT = 20;
const RELEASED = "50.0.0";

afterAll(cleanUpWorld);

describe("a seatd program that is not the daemon", () => {
  test("is not read: one whose open files cannot be read leaves a move with no database to strand allowed", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, {
      latest: NEWER,
      serves: RELEASED,
      says: { schema: OLDER_SCHEMA, loads: true },
    });

    const done = await upgrade({
      mode: { kind: "to", version: RELEASED },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
      processes: seatdProgram({ holds: `${home}/elsewhere/seatd.db`, command: "seatd-pipe", isHidden: true }),
    });

    expect(done.exitCode).toBe(0);
    expect(buildPicture(installed)).toMatchObject(
      installedBuild(RELEASED, { schema: OLDER_SCHEMA, loads: true }),
    );
  });
});

describe("a daemon not running now whose unit names its root", () => {
  test("decides: --to a release older than the database in that root is DATABASE_NEWER, naming it", async () => {
    const { home, installed } = newHome();
    // A root with a space in its name, which systemctl prints with the assignment in double quotes.
    const unitDatabase = `${home}/unit root/seatd.db`;
    writeDatabaseAt(unitDatabase, DATABASE_AT);
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, {
      latest: NEWER,
      serves: RELEASED,
      says: { schema: OLDER_SCHEMA, loads: true },
    });
    const systemd = await systemdStandIn(home, {
      runs: installed,
      environment: `LANG=C "SEATD_ROOT=${home}/unit root"`,
    });

    const done = await upgrade({
      mode: { kind: "to", version: RELEASED },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "DATABASE_NEWER",
      reason: expect.stringContaining(`${unitDatabase} is at schema ${DATABASE_AT}`),
    });
    expect(buildPicture(installed)).toEqual(before);
  });
});
