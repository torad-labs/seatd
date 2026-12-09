import { afterAll, describe, expect, test } from "bun:test";
import {
  createProcessFactsMemory,
  type MemoryRead,
  type ProcessFactsMemory,
} from "@seatd/host/process-facts.memory";
import { parseProcessStart } from "@seatd/host/process-start";
import { buildScript, makeInstalled, pictureOf } from "../adapters/host-files/_install-tree.ts";
import { migrateCommand, writeDatabaseAt } from "../adapters/sqlite/_database-file.ts";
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

const DAEMON_PID = 4242;

/** A process table holding one running seatd daemon, which holds `database` open, or whose open files cannot be read. */
function daemonHolding(database: string, input: { readonly isHidden?: boolean } = {}): ProcessFactsMemory {
  const processes = createProcessFactsMemory();
  const unreadable: MemoryRead[] = [];
  if (input.isHidden === true) {
    unreadable.push("openFiles");
  }
  const start = parseProcessStart("1000");
  if (start === undefined) {
    throw new Error("no start");
  }
  processes.put(
    {
      pid: DAEMON_PID,
      start,
      parent: 1,
      group: DAEMON_PID,
      terminal: 0,
      foregroundGroup: 0,
      cpuTicks: 0,
      run: "sleeping",
      command: "seatd-daemon",
    },
    {
      openFiles: [{ descriptor: 7, isWritable: true, device: 1n, inode: 2n, path: database }],
      unreadable,
    },
  );
  return processes;
}

describe("--to a release", () => {
  test("whose schema is older than the database's is DATABASE_NEWER, and nothing is replaced", async () => {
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
  });

  test("whose schema is the database's is put in place", async () => {
    const { home, installed } = newHome();
    writeDatabaseAt(databaseIn(home), DATABASE_AT);
    const says = { schema: DATABASE_AT, loads: true };
    const { base } = await releaseServer(home, { latest: NEWER, serves: RELEASED, says });

    const done = await upgrade({
      mode: { kind: "to", version: RELEASED },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(0);
    expect(buildPicture(installed)).toMatchObject(installedBuild(RELEASED, says));
  });
});

describe("--rollback to a build that predates naming its schema", () => {
  test("is let through while the database is at the schema written when the build was kept", async () => {
    const { home, installed } = newHome();
    writeDatabaseAt(databaseIn(home), DATABASE_AT);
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

    expect(done.reply).toMatchObject({ ok: true, result: { action: "rolledBack", to: OLD_BUILD } });
    expect(buildPicture(installed)).toMatchObject(before);
  });

  test("is DATABASE_NEWER once the new daemon has migrated past it, and nothing is replaced", async () => {
    const { home, installed } = newHome();
    writeDatabaseAt(databaseIn(home), DATABASE_AT);
    const { base } = await releaseServer(home, { latest: NEWER });
    await upgrade({ mode: { kind: "latest" }, home, installed, base, systemctl: `${home}/nowhere` });
    writeDatabaseAt(databaseIn(home), MIGRATED);
    const upgraded = buildPicture(installed);

    const done = await upgrade({
      mode: { kind: "rollback" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({ ok: false, error: "DATABASE_NEWER" });
    expect(buildPicture(installed)).toEqual(upgraded);
  });
});

describe("--rollback to a build kept with no schema written beside it", () => {
  test("is DATABASE_UNKNOWN over a database", async () => {
    const { home, installed } = newHome();
    makeInstalled(`${installed}/.seatd-previous`, {
      executable: buildScript(OLD_BUILD),
      library: "library kept",
    });
    writeDatabaseAt(databaseIn(home), DATABASE_AT);
    const before = pictureOf(installed);

    const done = await upgrade({
      mode: { kind: "rollback" },
      home,
      installed,
      base: "http://127.0.0.1:9/unused",
      systemctl: `${home}/nowhere`,
    });

    expect(done.reply).toMatchObject({ ok: false, error: "DATABASE_UNKNOWN" });
    expect(buildPicture(installed)).toEqual(before);
  });
});

describe("a restart that fails after the new daemon migrated the database", () => {
  test("does not offer a rollback, and a rollback asked for anyway is refused", async () => {
    const { home, installed } = newHome();
    writeDatabaseAt(databaseIn(home), DATABASE_AT);
    const { base } = await releaseServer(home, { latest: NEWER });
    const systemd = await systemdStandIn(home, {
      runs: installed,
      failing: "seatd.service",
      onRestart: migrateCommand(databaseIn(home), MIGRATED),
    });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
    });
    const back = await upgrade({
      mode: { kind: "rollback" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
    });

    expect(done.reply).toMatchObject({
      error: "RESTART_FAILED",
      hint: expect.stringContaining("a rollback would be refused"),
    });
    expect(String(done.reply.hint)).not.toContain("--rollback puts");
    expect(back.reply).toMatchObject({ ok: false, error: "DATABASE_NEWER" });
  });
});

describe("a running daemon whose database is not at this shell's root", () => {
  test("decides: --to a release older than the database it holds open is DATABASE_NEWER, naming that database", async () => {
    const { home, installed } = newHome();
    const elsewhere = `${home}/other-root/seatd.db`;
    writeDatabaseAt(elsewhere, DATABASE_AT);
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
      processes: daemonHolding(elsewhere),
    });

    expect(done.exitCode).toBe(REFUSED_EXIT);
    expect(done.reply).toMatchObject({
      ok: false,
      error: "DATABASE_NEWER",
      reason: expect.stringContaining(`${elsewhere} is at schema ${DATABASE_AT}`),
    });
    expect(buildPicture(installed)).toEqual(before);
  });
});

describe("a running seatd daemon whose open files cannot be read", () => {
  test("refuses a move to a build that opens an older schema as DATABASE_UNKNOWN", async () => {
    const { home, installed } = newHome();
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
      processes: daemonHolding(`${home}/other-root/seatd.db`, { isHidden: true }),
    });

    expect(done.reply).toMatchObject({ ok: false, error: "DATABASE_UNKNOWN" });
    expect(buildPicture(installed)).toEqual(before);
  });

  test("lets a build through that opens at least the schema of the one in place", async () => {
    const { home, installed } = newHome();
    const { base } = await releaseServer(home, { latest: NEWER });

    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
      processes: daemonHolding(`${home}/other-root/seatd.db`, { isHidden: true }),
    });

    expect(done.exitCode).toBe(0);
    expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
  });
});
