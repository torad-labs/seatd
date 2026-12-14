import { afterAll, expect, test } from "bun:test";
import { buildScript, makeInstalled } from "../adapters/host-files/_install-tree.ts";
import { pendingMigration, writeDatabaseAt } from "../adapters/sqlite/_database-file.ts";
import { cutOffSwap } from "./_cut-off-swap.ts";
import { systemdStandIn } from "./_systemd-stand-in.ts";
import {
  buildPicture,
  cleanUpWorld,
  installedBuild,
  NEWER,
  newHome,
  OLD_BUILD,
  upgrade,
} from "./_upgrade-world.ts";

const UNUSED = "http://127.0.0.1:9/unused";
const OLD_SCHEMA = 10;
const MIGRATED = 20;

afterAll(cleanUpWorld);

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

test("a missing systemctl on a systemd host does not authorize a downgrade", async () => {
  const { home, installed } = newHome();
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
