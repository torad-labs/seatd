import { afterAll, describe, expect, test } from "bun:test";
import { createWorkspaceRepositorySqlite } from "#adapters/sqlite/workspace.sqlite.ts";
import {
  type Daemon,
  daemonOver as daemonOn,
  declaredAfterRestart,
  LAUNCHED,
  processEnds,
  RENAMED,
  renamedRunning,
  renamesAfterRestart,
} from "./_seat-renames-disk.ts";
import { spawnRequest } from "./_seat-world.ts";
import { fillDisk, newSeatdFile, refuseWrites } from "./_seatd-file.ts";
import { createSeatRenames } from "./seat-renames.ts";

/*
 * What follows a seat's rename over `seatd.db` on disk, when the disk refuses a write (33-session-names.md sections
 * 3 to 5): a rename whose fold was refused never moves a seat started again under its old name, a fold the full disk
 * refuses keeps everything as it was, and a rename that took is answered so whatever its workspace panes do.
 */

/** A launch environment larger than the room left on one of SQLite's 4 KiB pages beside another like it. */
const LARGE_ENV_BYTES = 3000;

const cleanup = new DisposableStack();
afterAll(() => {
  cleanup.dispose();
});

function daemonOver(path: string): Daemon {
  return daemonOn(path, cleanup);
}

function never(): never {
  throw new Error("the spawn opened no episode");
}

/** A launch environment that fills most of a page. */
function largeEnv(): Readonly<Record<string, string>> {
  return Object.fromEntries([["NOTE", "x".repeat(LARGE_ENV_BYTES)]]);
}

describe("a renamed seat whose fold the disk refused, started again under the name it was launched under", () => {
  test("keeps its declaration with the running seat when the next daemon starts, and the stale rename goes", async () => {
    const path = newSeatdFile(cleanup);
    const first = daemonOver(path);
    await renamedRunning(first);
    {
      using _refused = refuseWrites(first.seatd, { statement: "DELETE", table: "seat_declarations" });
      await processEnds(first);
    }
    const again = await first.world.spawned(spawnRequest("eli-1"));
    expect(first.world.seats.isAlive(LAUNCHED)).toBe(true);

    const next = daemonOver(path);
    await next.world.seats.takeOver();

    expect(declaredAfterRestart(path)).toEqual([LAUNCHED]);
    expect(renamesAfterRestart(path)).toEqual([]);
    expect(next.world.folds).toEqual([]);
    expect(next.world.episodes.get(again.episode ?? never())?.seat).toBe(LAUNCHED);
  });
});

describe("a renamed seat whose process ends while the disk is full", () => {
  test("a fold the full disk refuses keeps the declaration, the stored rename and the episode as they were", async () => {
    const path = newSeatdFile(cleanup);
    const daemon = daemonOver(path);
    const episode = await renamedRunning(daemon, largeEnv());

    {
      using _full = fillDisk(daemon.seatd);
      await processEnds(daemon);
    }

    expect(daemon.seatd.database.inTransaction).toBe(false);
    expect(daemon.world.seats.isAlive(LAUNCHED)).toBe(false);
    expect(declaredAfterRestart(path)).toEqual([LAUNCHED]);
    expect(renamesAfterRestart(path)).toEqual([[LAUNCHED, RENAMED]]);
    expect(daemon.world.episodes.get(episode)?.seat).toBe(LAUNCHED);
    const warned = daemon.world.logger.lines().find((line) => line.level === "warn");
    expect(String(warned?.fields?.error)).toContain("database or disk is full");
  });
});

describe("a running seat renamed while the disk refuses its workspace's panes", () => {
  test("answers the rename it kept, with its panes left as they were and the refusal logged", async () => {
    const path = newSeatdFile(cleanup);
    const daemon = daemonOver(path);
    await daemon.world.spawned(spawnRequest("eli-1"));
    const workspaces = createWorkspaceRepositorySqlite(daemon.seatd.database);
    workspaces.put({
      workspace: {
        id: "w1",
        name: "fleet",
        revision: 1,
        windows: [{ id: "win1", name: "main", root: { kind: "pane", id: "p1", seat: "eli-1" } }],
        layouts: [],
      },
      expectedRevision: null,
    });
    const renames = createSeatRenames({
      seats: daemon.world.seats,
      declarations: daemon.declarations,
      workspaces,
      logger: daemon.world.logger,
      now: () => daemon.world.clock.now(),
    });

    const renamed = await (async (): ReturnType<typeof renames.rename> => {
      using _refused = refuseWrites(daemon.seatd, { statement: "UPDATE", table: "workspaces" });
      return await renames.rename(LAUNCHED, { to: RENAMED, cause: "caller" });
    })();

    expect(renamed).toMatchObject({ ok: true, value: { seat: LAUNCHED, from: LAUNCHED, to: RENAMED } });
    expect(daemon.world.seats.nameOf(LAUNCHED)).toBe(RENAMED);
    expect(renamesAfterRestart(path)).toEqual([[LAUNCHED, RENAMED]]);
    expect(JSON.stringify(workspaces.list())).toContain('"eli-1"');
    expect(daemon.world.logger.lines().some((line) => line.level === "warn")).toBe(true);
  });
});
