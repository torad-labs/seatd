import { afterAll, describe, expect, test } from "bun:test";
import { buildScript, makeInstalled, pictureOf } from "../adapters/host-files/_install-tree.ts";
import { migrateCommand, writeDatabaseAt } from "../adapters/sqlite/_database-file.ts";
import { seatdProgram } from "./_seatd-processes.ts";
import { systemdStandIn } from "./_systemd-stand-in.ts";
import {
  buildPicture,
  cleanUpWorld,
  installedBuild,
  NEWER,
  newHome,
  OLD_BUILD,
  releaseServer,
  upgrade,
} from "./_upgrade-world.ts";

/*
 * A build is put in place only over a database its daemon can open: a daemon migrates seatd.db forward at start and
 * refuses one newer than its own schema, so `--to` and `--rollback` never move to a build that would leave the daemon
 * unable to start, and a failed restart never sends a person to a rollback that would be refused. The database is the
 * one each running seatd daemon holds open, wherever its root is, as well as this shell's root's.
 */

const REFUSED_EXIT = 4;
const OLDER_SCHEMA = 10;
const DATABASE_AT = 20;
const MIGRATED = 40;
const RELEASED = "50.0.0";

afterAll(cleanUpWorld);

function databaseIn(home: string): string {
  return `${home}/root/seatd.db`;
}

describe("--to a release", () => {
  test("a release must open at least the installed database schema before it can replace any files", async () => {
    const { home, installed } = newHome();
    writeDatabaseAt(databaseIn(home), DATABASE_AT);
    const before = pictureOf(installed);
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
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({ ok: false, error: "DATABASE_NEWER" });
    expect(String(done.reply.reason)).toContain(
      `is at schema ${DATABASE_AT}, newer than the ${OLDER_SCHEMA} seatd ${RELEASED} opens`,
    );
    expect(buildPicture(installed)).toEqual(before);
    const says = { schema: DATABASE_AT, loads: true };
    const compatible = await releaseServer(home, { latest: NEWER, serves: RELEASED, says });

    const accepted = await upgrade({
      mode: { kind: "to", version: RELEASED },
      home,
      installed,
      base: compatible.base,
      systemctl: `${home}/nowhere`,
    });

    expect(accepted.exitCode).toBe(0);
    expect(buildPicture(installed)).toMatchObject(installedBuild(RELEASED, says));
  });
});

describe("--rollback to a build that predates naming its schema", () => {
  test("rollback succeeds before migration but is neither offered nor allowed after a failed restart migrates", async () => {
    const { home, installed } = newHome();
    writeDatabaseAt(databaseIn(home), DATABASE_AT);
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, { latest: NEWER });
    const input = { home, installed, base, systemctl: `${home}/nowhere` };
    const first = await upgrade({ ...input, mode: { kind: "latest" } });
    expect(first.exitCode).toBe(0);
    expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));

    const done = await upgrade({ ...input, mode: { kind: "rollback" } });
    expect(done.reply).toMatchObject({ ok: true, result: { action: "rolledBack", to: OLD_BUILD } });
    expect(buildPicture(installed)).toMatchObject(before);
    const systemd = await systemdStandIn(home, {
      runs: installed,
      failing: "seatd.service",
      onRestart: migrateCommand(databaseIn(home), MIGRATED),
    });
    const failed = await upgrade({ ...input, mode: { kind: "latest" }, systemctl: systemd.folder });
    expect(failed.exitCode).toBe(REFUSED_EXIT);
    expect(failed.reply).toMatchObject({
      error: "RESTART_FAILED",
      hint: expect.stringContaining("a rollback would be refused"),
    });
    expect(String(failed.reply.hint)).not.toContain("--rollback puts");
    const upgraded = buildPicture(installed);
    expect(upgraded).toMatchObject(installedBuild(NEWER));

    const refused = await upgrade({ ...input, mode: { kind: "rollback" } });
    expect(refused.exitCode).toBe(REFUSED_EXIT);
    expect(refused.reply).toMatchObject({ ok: false, error: "DATABASE_NEWER" });
    expect(buildPicture(installed)).toEqual(upgraded);
  });
});

/** An install whose kept build says nothing of the schema it opens. */
function homeWithKeptBuild(): ReturnType<typeof newHome> {
  const world = newHome();
  makeInstalled(`${world.installed}/.seatd-previous`, {
    executable: buildScript(OLD_BUILD),
    library: "library kept",
  });
  return world;
}

describe("--rollback to a build kept with no schema written beside it", () => {
  test("is DATABASE_UNKNOWN over a database, and goes back where there is none", async () => {
    const mode = { kind: "rollback" } as const;
    const base = "http://127.0.0.1:9/unused";
    const { home, installed } = homeWithKeptBuild();
    writeDatabaseAt(databaseIn(home), DATABASE_AT);
    const before = pictureOf(installed);
    const refused = await upgrade({ mode, home, installed, base, systemctl: `${home}/nowhere` });
    expect(refused.reply).toMatchObject({ ok: false, error: "DATABASE_UNKNOWN" });
    expect(buildPicture(installed)).toEqual(before);

    const bare = homeWithKeptBuild();
    const back = await upgrade({
      mode,
      home: bare.home,
      installed: bare.installed,
      base,
      systemctl: `${bare.home}/nowhere`,
    });
    expect(back.reply).toMatchObject({ ok: true, result: { action: "rolledBack", to: OLD_BUILD } });
  });
});

describe("a running daemon whose database is not at this shell's root", () => {
  test("a downgrade names the open database or reports it unknown; a forward move can proceed blind", async () => {
    const { home, installed } = newHome();
    const elsewhere = `${home}/other-root/seatd.db`;
    writeDatabaseAt(elsewhere, DATABASE_AT);
    const before = pictureOf(installed);
    const { base } = await releaseServer(home, {
      latest: NEWER,
      serves: RELEASED,
      says: { schema: OLDER_SCHEMA, loads: true },
    });

    const input = { home, installed, base, systemctl: `${home}/nowhere` };
    const mode = { kind: "to", version: RELEASED } as const;
    const done = await upgrade({ ...input, mode, processes: seatdProgram({ holds: elsewhere }) });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "DATABASE_NEWER",
      reason: expect.stringContaining(`${elsewhere} is at schema ${DATABASE_AT}`),
    });
    expect(buildPicture(installed)).toEqual(before);

    const processes = seatdProgram({ holds: elsewhere, isHidden: true });
    const unknown = await upgrade({ ...input, mode, processes });
    expect(unknown.exitCode).toBe(REFUSED_EXIT);
    expect(unknown.reply).toMatchObject({ ok: false, error: "DATABASE_UNKNOWN" });
    expect(buildPicture(installed)).toEqual(before);

    const forward = await releaseServer(home, { latest: NEWER });
    const allowed = await upgrade({ ...input, mode: { kind: "latest" }, base: forward.base, processes });
    expect(allowed.exitCode).toBe(0);
    expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
  });
});
