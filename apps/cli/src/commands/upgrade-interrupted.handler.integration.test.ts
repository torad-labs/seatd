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

test("an unreadable systemd source cannot hide a newer database at any other known root", async () => {
  const { home, installed, root } = newHome();
  const target = DATABASE_SCHEMA + 1;
  const file = `${home}/settings`;
  await Bun.write(file, `SEATD_ROOT=${home}/file\n`);
  const systemd = await systemdStandIn(home, {
    runs: installed,
    environment: `SEATD_ROOT=${home}/unit`,
    environmentFiles: `${home}/missing (ignore_errors=no)\n${file} (ignore_errors=no)`,
  });
  const before = buildPicture(installed);
  const { base } = await releaseServer(home, { latest: NEWER, says: { schema: target, loads: true } });
  const running = `${home}/running/seatd.db`;
  const databases = {
    shell: `${root}/seatd.db`,
    running,
    unit: `${home}/unit/seatd.db`,
    file: `${home}/file/seatd.db`,
  };
  for (const [source, database] of Object.entries(databases)) {
    writeDatabaseAt(database, target + 1);
    const done = await upgrade({
      mode: { kind: "latest" },
      home,
      installed,
      base,
      systemctl: systemd.folder,
      processes: seatdProgram({ holds: running }),
    });
    expect(done.reply, source).toMatchObject({
      error: "DATABASE_NEWER",
      reason: expect.stringContaining(database),
    });
    expect(buildPicture(installed), source).toEqual(before);
    // Leave this database compatible so only the next source can veto the move.
    writeDatabaseAt(database, OLD_SCHEMA);
  }
});

test("rollback and recovery preserve both builds until systemctl can confirm the daemon is ready", async () => {
  const { home, installed, root } = newHome();
  writeDatabaseAt(`${root}/seatd.db`, OLD_SCHEMA);
  makeInstalled(`${installed}/.seatd-previous`, {
    executable: buildScript(OLD_BUILD, { schema: OLD_SCHEMA, loads: true }),
    library: "older library",
  });
  const before = buildPicture(installed);
  const input = { home, installed, mode: { kind: "rollback" }, base: UNUSED, isSystemdHere: true } as const;
  const missing = await upgrade({ ...input, systemctl: `${home}/nowhere` });
  expect(missing.reply).toMatchObject({ error: "DATABASE_UNKNOWN" });
  expect(buildPicture(installed)).toEqual(before);

  const systemd = await systemdStandIn(home, { runs: installed, isStarting: true });
  const starting = { ...input, systemctl: systemd.folder };
  const rollback = await upgrade(starting);
  expect(rollback.reply).toMatchObject({
    error: "DATABASE_UNKNOWN",
    reason: expect.stringContaining("starting"),
  });
  expect(buildPicture(installed)).toEqual(before);

  cutOffSwap(installed, { placed: 2, fromOpens: OLD_SCHEMA });
  const interrupted = buildPicture(installed);
  const recovery = await upgrade(starting);
  expect(recovery.reply).toMatchObject({
    error: "INSTALL_INTERRUPTED",
    reason: expect.stringContaining("starting"),
  });
  expect(buildPicture(installed)).toEqual(interrupted);
});

test("final database discovery includes files held on either side of the systemd readiness check", async () => {
  for (const [change, before, after] of [
    ["opens", "daemon.log", "seatd.db"],
    ["closes", "seatd.db", "daemon.log"],
  ] as const) {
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
    expect(current, change).toEqual({ path: database, state: { kind: "at", schema: MIGRATED } });
  }
});

test("unsetting the root by name or exact assignment exposes the migrated default database", async () => {
  for (const unsetEnvironment of ["SEATD_ROOT", "SEATD_ROOT=/empty"]) {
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
    expect(done.reply.result, unsetEnvironment).toMatchObject({ recovered: { action: "finished" } });
  }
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
