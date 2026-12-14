import { afterAll, describe, expect, test } from "bun:test";
import { buildScript, makeInstalled, pictureOf } from "../adapters/host-files/_install-tree.ts";
import { pendingMigration, writeDatabaseAt } from "../adapters/sqlite/_database-file.ts";
import { cutOffSwap } from "./_cut-off-swap.ts";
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
 * Where `seatd upgrade` looks for the database a change must not strand, beyond this shell's root: only a daemon holds
 * seatd.db open, so only a daemon's open files are read, and a daemon not running now is found by the root its unit
 * names.
 */

const REFUSED_EXIT = 4;
const OLDER_SCHEMA = 10;
const DATABASE_AT = 20;
const RELEASED = "50.0.0";

afterAll(cleanUpWorld);

const UNUSED = "http://127.0.0.1:9/unused";

test.each(["manager", "file"])("a stopped daemon's %s root prevents an unsafe rollback", async (source) => {
  const { home, installed } = newHome();
  const root = `${home}/other root`;
  const file = `${home}/daemon settings`;
  await Bun.write(file, `# configuration\nTORAD_FLEET_ROOT = '${root}'\n`);
  let settings: { managerEnvironment?: string; environmentFiles?: string } = {
    environmentFiles: `${home}/missing (ignore_errors=yes)\n${file} (ignore_errors=no)`,
  };
  if (source === "manager") {
    settings = { managerEnvironment: `LANG=C "SEATD_ROOT=${root}"` };
  }
  const systemd = await systemdStandIn(home, { runs: installed, ...settings });
  writeDatabaseAt(`${root}/seatd.db`, DATABASE_AT);
  makeInstalled(`${installed}/.seatd-previous`, {
    executable: buildScript(OLD_BUILD, { schema: OLDER_SCHEMA, loads: true }),
    library: "older library",
  });
  const before = buildPicture(installed);
  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: UNUSED,
    systemctl: systemd.folder,
  });
  expect(done.reply).toMatchObject({ error: "DATABASE_NEWER", reason: expect.stringContaining(root) });
  expect(buildPicture(installed)).toEqual(before);
});

test("recovery finishes forward when only an environment file reveals the migration", async () => {
  const { home, installed } = newHome();
  const file = `${home}/settings`;
  await Bun.write(file, `OTHER="unrelated" trailing\nSEATD_ROOT=${home}/migrated\n`);
  writeDatabaseAt(`${home}/migrated/seatd.db`, DATABASE_AT);
  const systemd = await systemdStandIn(home, {
    runs: installed,
    environment: `SEATD_ROOT=${home}/before`,
    environmentFiles: `${file} (ignore_errors=no)`,
  });
  cutOffSwap(installed, { placed: 2, fromOpens: OLDER_SCHEMA });
  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: UNUSED,
    systemctl: systemd.folder,
  });
  expect(done.reply.result).toMatchObject({ recovered: { action: "finished" } });
  expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
});

test("a daemon's default state root uses the manager home and the service's XDG state directory", async () => {
  const { home, installed } = newHome();
  const file = `${home}/settings`;
  await Bun.write(file, `XDG_STATE_HOME="${home}/custom state"\n`);
  writeDatabaseAt(`${home}/custom state/seatd/seatd.db`, DATABASE_AT);
  const systemd = await systemdStandIn(home, {
    runs: installed,
    managerEnvironment: `HOME=${home}`,
    environmentFiles: `${file} (ignore_errors=no)`,
  });
  cutOffSwap(installed, { placed: 2, fromOpens: OLDER_SCHEMA });
  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: UNUSED,
    systemctl: systemd.folder,
  });
  expect(done.reply.result).toMatchObject({ recovered: { action: "finished" } });
});

test("an unreadable required environment file is not proof that no database exists", async () => {
  const { home, installed } = newHome();
  const systemd = await systemdStandIn(home, {
    runs: installed,
    environmentFiles: `${home}/missing (ignore_errors=no)`,
  });
  cutOffSwap(installed, { placed: 2, fromOpens: OLDER_SCHEMA });
  const before = buildPicture(installed);
  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: UNUSED,
    systemctl: systemd.folder,
  });
  expect(done.reply).toMatchObject({ error: "INSTALL_INTERRUPTED" });
  expect(buildPicture(installed)).toEqual(before);
});

test.each(["rollback", "to"] as const)(
  "a migration during --%s restores the installed build and its previous slot",
  async (kind) => {
    const { home, installed, root } = newHome();
    const says = { schema: OLDER_SCHEMA, loads: true };
    makeInstalled(`${installed}/.seatd-previous`, {
      executable: buildScript(OLD_BUILD, says),
      library: "older library",
    });
    const before = buildPicture(installed);
    const { base } = await releaseServer(home, { latest: NEWER, serves: RELEASED, says });
    let database = `${root}/seatd.db`;
    if (kind === "rollback") {
      database = `${home}/other/seatd.db`;
    }
    const processes = seatdProgram({ holds: database });
    writeDatabaseAt(database, OLDER_SCHEMA);
    let migrated = false;
    const disk = {
      flush(): void {
        if (!migrated && buildPicture(installed)["/seatd"] !== before["/seatd"]) {
          writeDatabaseAt(database, DATABASE_AT);
          const users = processes.ofUser();
          if (users.kind === "known") {
            for (const pid of users.value) {
              processes.remove(pid);
            }
          }
          migrated = true;
        }
      },
      notice: (): undefined => undefined,
    };
    const done = await upgrade({
      mode: { kind, version: RELEASED },
      home,
      installed,
      base,
      systemctl: `${home}/nowhere`,
      disk,
      processes,
    });
    expect(migrated).toBe(true);
    expect(done.reply).toMatchObject({ error: "DATABASE_NEWER", reason: expect.stringContaining(database) });
    expect(buildPicture(installed)).toEqual(before);
  },
);

test("a pending WAL migration cannot commit behind a successful rollback", async () => {
  const { home, installed, root } = newHome();
  const database = `${root}/seatd.db`;
  makeInstalled(`${installed}/.seatd-previous`, {
    executable: buildScript(OLD_BUILD, { schema: OLDER_SCHEMA, loads: true }),
    library: "older library",
  });
  writeDatabaseAt(database, OLDER_SCHEMA);
  const before = buildPicture(installed);
  using migration = pendingMigration(database, DATABASE_AT);
  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: UNUSED,
    systemctl: `${home}/nowhere`,
  });
  migration.commit();
  expect(done.reply).toMatchObject({ error: "DATABASE_UNKNOWN" });
  expect(buildPicture(installed)).toEqual(before);
});

test("recovery leaves a pending WAL migration's newer executable and both builds untouched", async () => {
  const { home, installed, root } = newHome();
  const database = `${root}/seatd.db`;
  writeDatabaseAt(database, OLDER_SCHEMA);
  cutOffSwap(installed, { placed: 2, fromOpens: OLDER_SCHEMA });
  const before = buildPicture(installed);
  using migration = pendingMigration(database, DATABASE_AT);
  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: UNUSED,
    systemctl: `${home}/nowhere`,
  });
  migration.commit();
  expect(done.reply).toMatchObject({ error: "INSTALL_INTERRUPTED" });
  expect(buildPicture(installed)).toEqual(before);
});

test("recovery can reverse an undo if the daemon migrates while its old files return", async () => {
  const { home, installed, root } = newHome();
  const database = `${root}/seatd.db`;
  cutOffSwap(installed, { placed: 2, fromOpens: OLDER_SCHEMA });
  let migrated = false;
  const disk = {
    flush(): void {
      if (!migrated && buildPicture(installed)["/seatd"] === `file 755: ${buildScript(OLD_BUILD)}`) {
        writeDatabaseAt(database, DATABASE_AT);
        migrated = true;
      }
    },
    notice: (): undefined => undefined,
  };
  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: UNUSED,
    systemctl: `${home}/nowhere`,
    disk,
  });
  expect(done.reply.result).toMatchObject({ recovered: { action: "finished" } });
  expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
});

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
