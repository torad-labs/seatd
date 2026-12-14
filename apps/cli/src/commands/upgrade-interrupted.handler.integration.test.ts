import { afterAll, expect, test } from "bun:test";
import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import { buildScript, makeInstalled } from "../adapters/host-files/_install-tree.ts";
import { pendingMigration, writeDatabaseAt } from "../adapters/sqlite/_database-file.ts";
import { UpgradeDatabases } from "../upgrade/daemon-database.service.ts";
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

const UNUSED = "http://127.0.0.1:9/unused";
const OLD_SCHEMA = 10;
const MIGRATED = 20;

afterAll(cleanUpWorld);

test.each(["shell", "running", "unit", "file"])(
  "an unreadable systemd source does not hide a newer %s database on a forward upgrade",
  async (source) => {
    const { home, installed, root } = newHome();
    const target = DATABASE_SCHEMA + 1;
    const file = `${home}/settings`;
    await Bun.write(file, `SEATD_ROOT=${home}/file\n`);
    const systemd = await systemdStandIn(home, {
      runs: installed,
      environment: `SEATD_ROOT=${home}/unit`,
      environmentFiles: `${home}/missing (ignore_errors=no)\n${file} (ignore_errors=no)`,
    });
    let database = `${home}/${source}/seatd.db`;
    if (source === "shell") {
      database = `${root}/seatd.db`;
    }
    writeDatabaseAt(database, target + 1);
    const before = buildPicture(installed);
    const { base } = await releaseServer(home, { latest: NEWER, says: { schema: target, loads: true } });
    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
      processes: seatdProgram({ holds: `${home}/running/seatd.db` }),
    });
    expect(done.reply).toMatchObject({ error: "DATABASE_NEWER", reason: expect.stringContaining(database) });
    expect(buildPicture(installed)).toEqual(before);
  },
);

test.each([
  ["rollback", "DATABASE_UNKNOWN"],
  ["recovery", "INSTALL_INTERRUPTED"],
])("%s leaves both builds intact while the outgoing daemon is still starting", async (mode, error) => {
  const { home, installed, root } = newHome();
  const systemd = await systemdStandIn(home, { runs: installed, isStarting: true });
  if (mode === "recovery") {
    cutOffSwap(installed, { placed: 2, fromOpens: OLD_SCHEMA });
  } else {
    makeInstalled(`${installed}/.seatd-previous`, {
      executable: buildScript(OLD_BUILD, { schema: OLD_SCHEMA, loads: true }),
      library: "older library",
    });
  }
  writeDatabaseAt(`${root}/seatd.db`, OLD_SCHEMA);
  const before = buildPicture(installed);
  const done = await upgrade({
    mode: { kind: "rollback" },
    home,
    installed,
    base: UNUSED,
    systemctl: systemd.folder,
  });
  expect(done.reply).toMatchObject({ error, reason: expect.stringContaining("starting") });
  expect(buildPicture(installed)).toEqual(before);
});

test.each([
  ["opens", "daemon.log", "seatd.db"],
  ["closes", "seatd.db", "daemon.log"],
])("a daemon %s its old database while systemd reports readiness", async (_, before, after) => {
  const { home, root } = newHome();
  const database = `${home}/old/seatd.db`;
  writeDatabaseAt(database, OLD_SCHEMA);
  const sources = {
    rootFlag: root,
    env: {},
    processes: seatdProgram({ holds: `${home}/old/${before}` }),
    unitRoots(): Promise<Result<string, string>[]> {
      // The daemon inherited its root before the unit environment changed.
      writeDatabaseAt(database, MIGRATED);
      sources.processes = seatdProgram({ holds: `${home}/old/${after}` });
      return Promise.resolve([ok(root)]);
    },
  };
  using databases = new UpgradeDatabases(sources);
  const current = await databases.read("final");
  expect(current).toEqual({ path: database, state: { kind: "at", schema: MIGRATED } });
});

test.each(["SEATD_ROOT", "SEATD_ROOT=/empty"])(
  "UnsetEnvironment=%s exposes the default database",
  async (unsetEnvironment) => {
    const { home, installed } = newHome();
    writeDatabaseAt(`${home}/.local/state/seatd/seatd.db`, MIGRATED);
    const systemd = await systemdStandIn(home, {
      runs: installed,
      managerEnvironment: `HOME=${home} SEATD_ROOT=/empty`,
      unsetEnvironment,
    });
    cutOffSwap(installed, { placed: 2, fromOpens: OLD_SCHEMA });
    const done = await upgrade({
      home,
      installed,
      mode: { kind: "rollback" },
      base: UNUSED,
      systemctl: systemd.folder,
    });
    expect(done.reply.result).toMatchObject({ recovered: { action: "finished" } });
  },
);

test("a compatible shell database cannot authorize a downgrade when systemctl is missing", async () => {
  const { home, installed, root } = newHome();
  writeDatabaseAt(`${root}/seatd.db`, OLD_SCHEMA);
  makeInstalled(`${installed}/.seatd-previous`, {
    executable: buildScript(OLD_BUILD, { schema: OLD_SCHEMA, loads: true }),
    library: "older library",
  });
  const before = buildPicture(installed);
  const done = await upgrade({
    home,
    installed,
    mode: { kind: "rollback" },
    base: UNUSED,
    systemctl: `${home}/nowhere`,
    isSystemdHere: true,
  });
  expect(done.reply).toMatchObject({ error: "DATABASE_UNKNOWN" });
  expect(buildPicture(installed)).toEqual(before);
});

test("a new database with a pending migration during undo retains the newer executable and journal", async () => {
  const { home, installed, root } = newHome();
  const database = `${root}/seatd.db`;
  cutOffSwap(installed, { placed: 2, fromOpens: OLD_SCHEMA });
  let writer: ReturnType<typeof pendingMigration> | undefined;
  const disk = {
    flush(): void {
      if (
        writer === undefined &&
        buildPicture(installed)["/seatd"] === `file 755: ${buildScript(OLD_BUILD)}`
      ) {
        writeDatabaseAt(database, OLD_SCHEMA);
        writer = pendingMigration(database, MIGRATED);
      }
    },
    notice: (): undefined => undefined,
  };
  const input = {
    home,
    installed,
    mode: { kind: "rollback" } as const,
    base: UNUSED,
    systemctl: `${home}/nowhere`,
  };
  try {
    const done = await upgrade({ ...input, disk });
    writer?.commit();
    expect(done.reply).toMatchObject({ error: "INSTALL_INTERRUPTED" });
    expect(buildPicture(installed)).toMatchObject(installedBuild(NEWER));
  } finally {
    writer?.[Symbol.dispose]();
  }
  const settled = await upgrade(input);
  expect(settled.reply.result).toMatchObject({ recovered: { action: "finished" } });
});
