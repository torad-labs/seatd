import { afterAll, expect, test } from "bun:test";
import { createDeclarationRepositorySqlite } from "#adapters/sqlite/declaration.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { DeclarationRead } from "#features/declarations/declaration.types.ts";
import {
  createDeclarationsService,
  type DeclarationsService,
} from "#features/declarations/declarations.service.ts";
import { createRunningSessionMemory } from "#features/declarations/running-session.memory.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import { createSeatWorld, type SeatWorld, seatNamed } from "./_seat-world.ts";
import { createCountingIds, PROVIDER_TRUST } from "./_seat-world-parts.ts";
import { holdWriteLock, newSeatdFile, openDaemonConnection } from "./_seatd-file.ts";
import { declaredHarnessesOf } from "./fleet-bridges.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";
import { createSeatControlBridge } from "./seat-control-bridge.ts";

/*
 * A declared seat started while the disk refuses the write that records the session it runs onto its declaration
 * (15-fleet-commands.md section 3.3). The seat is up once the seat service started it, so the answer says it started,
 * with a warning that its session was not recorded, never a failure that would invite a second start. The seat
 * service and the declarations service are wired as the root wires them; the declarations are `seatd.db` on disk, and
 * the disk's refusal is another process holding its write lock.
 */

const SEAT = seatNamed("eli-1");
const WORK_DIR = "/home/m/eli";

const cleanup = new DisposableStack();
afterAll(() => {
  cleanup.dispose();
});

function harnesses(): HarnessCatalog {
  const catalog = harnessCatalogFrom(undefined);
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  return catalog.value;
}

interface Rig {
  readonly path: string;
  readonly world: SeatWorld;
  readonly declarations: DeclarationsService;
}

/** The declarations service over `seatd.db` on disk and the real seat service, with `eli-1` declared as claude. */
function rigged(): Rig {
  const path = newSeatdFile(cleanup);
  const world = createSeatWorld();
  const catalog = harnesses();
  const declarations = createDeclarationsService({
    repository: createDeclarationRepositorySqlite({ database: openDaemonConnection(path, cleanup).database }),
    seats: createSeatControlBridge({
      seats: world.seats,
      config: { harnesses: catalog, trustSettings: PROVIDER_TRUST.settings, seatEnv: {} },
      files: PROVIDER_TRUST.files,
    }),
    clock: world.clock,
    ids: createCountingIds(),
    runningSessions: createRunningSessionMemory(),
    harnesses: declaredHarnessesOf(catalog),
    logger: world.logger,
  });
  const declared = declarations.declare({ seat: SEAT, provider: "claude", workDir: WORK_DIR });
  if (!declared.ok) {
    throw new Error(`declare refused: ${JSON.stringify(declared.error)}`);
  }
  return { path, world, declarations };
}

/** The seat's row as a daemon started over the file next reads it. */
function rowAfterRestart(path: string): DeclarationRead | undefined {
  using next = openSeatdDatabase({ path });
  return createDeclarationRepositorySqlite({ database: next.database }).get(SEAT);
}

test("a locked disk warns without duplicating the start; the next start can record its own session", async () => {
  const rig = rigged();

  const started = await (async (): ReturnType<DeclarationsService["start"]> => {
    using _locked = holdWriteLock(rig.path);
    return await rig.declarations.start({ seat: SEAT });
  })();

  if (!started.ok) {
    throw new Error(`start failed: ${JSON.stringify(started.error)}`);
  }
  expect(started.value.warnings).toContain("sessionNotRecordedWarning");
  expect(rig.world.seats.isAlive(SEAT)).toBe(true);
  expect(rig.world.launcher.processes).toHaveLength(1);
  expect(rig.world.logger.lines().some((line) => line.level === "warn")).toBe(true);
  expect(rowAfterRestart(rig.path)).toMatchObject({ ok: true, value: { harnessSessionId: undefined } });
  expect((await rig.world.seats.kill(SEAT)).ok).toBe(true);
  const next = await rig.declarations.start({ seat: SEAT });

  if (!next.ok) {
    throw new Error(`start failed: ${JSON.stringify(next.error)}`);
  }
  expect(next.value.warnings).not.toContain("sessionNotRecordedWarning");
  const row = rowAfterRestart(rig.path);
  expect(row?.ok === true && row.value.harnessSessionId).toBeString();
});
test("recovery only reports the session warning while the disk is locked", async () => {
  const rig = rigged();

  const recovered = await (async (): ReturnType<DeclarationsService["recover"]> => {
    using _locked = holdWriteLock(rig.path);
    return await rig.declarations.recover();
  })();

  expect(recovered.failed).toEqual([]);
  expect(recovered.recovered).toMatchObject([{ seat: SEAT, warnings: ["sessionNotRecordedWarning"] }]);
  expect(rig.world.seats.isAlive(SEAT)).toBe(true);
  expect((await rig.world.seats.kill(SEAT)).ok).toBe(true);
  const next = await rig.declarations.recover();

  expect(next.recovered).toHaveLength(1);
  expect(next.recovered[0]).not.toHaveProperty("warnings");
});
