import { afterAll, expect, test } from "bun:test";
import type { PathLease } from "@seatd/host/path-lease.port";
import { hostFolderLease } from "../composition/platform.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { type CarriedWorld, inCarriedWorld, run, type Translator, taken } from "./_acp-carried-scene.ts";
import { isProcessRunning, type Launched } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * What a translator does through a row it holds when the folders it holds are not all there is, with the real
 * witnesses, hook, shims, leases, shells and the host's own process reads. A folder it did not take over is still
 * there: one whose owner record cannot be read, one whose lease the host has not given yet. A row is acted on only
 * when every such folder was asked and none lays claim to its id; a take-over under way is waited out first. What
 * each case left running is asked of the system, and what it left recorded of the folders.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
/** Open beyond its owner: such a record or folder is another's as far as anything shows, and is not read. */
const RECORD_OPEN = "644";
const FOLDER_OPEN = "755";
const RECORD_PRIVATE = "600";
const FOLDER_PRIVATE = "700";
const TAKEN_OVER = "took over the commands";

/** Everything a folder keeps as evidence, by its paths from the folder, sorted: its records, and any stop's mark. */
async function recordsIn(witness: LaunchWitness): Promise<readonly string[]> {
  const names = await Array.fromAsync(
    new Bun.Glob("{rows,launches,names,signalled}/**").scan({ cwd: witness.dir }),
  );
  return names.toSorted();
}

/** Two folders an earlier translator left, each with one command still running, and what they recorded then. */
interface Left {
  readonly one: LaunchWitness;
  readonly two: LaunchWitness;
  readonly shells: readonly [Launched, Launched];
  readonly kept: readonly (readonly string[])[];
}

/**
 * Two connections each run a command, shown as each of `rows`, and their translators end: one translator of the
 * session both are of, or one of each session when the second folder is `of` another.
 */
async function leftBy(
  world: CarriedWorld,
  left: { readonly rows: readonly [string, string]; readonly of?: FolderSession },
): Promise<Left> {
  const first = world.translator({ session: SESSION });
  let second = first;
  if (left.of !== undefined) {
    second = world.translator({ session: left.of });
  }
  const one = first.connect();
  const two = second.connect();
  const shells: [Launched, Launched] = [
    await world.serve(one, { callId: "call-one", rowId: left.rows[0] }),
    await world.serve(two, { callId: "call-two", rowId: left.rows[1] }),
  ];
  for (const translator of new Set([first, second])) {
    translator.witnesses.closeAll();
  }
  return { one, two, shells, kept: [await recordsIn(one), await recordsIn(two)] };
}

/** A name that a folder under the world's recovery root may have, of no folder that is there. */
function folderNameIn(world: CarriedWorld): string {
  return `${world.folders}/seatd-pipe-launches-${crypto.randomUUID()}`;
}

/** A path under the world's recovery root, as it is from that root. */
function fromRoot(world: CarriedWorld, path: string): string {
  return path.slice(world.folders.length + 1);
}

/** How many folders a translator has said it took over. */
function takenOverBy(translator: Translator): number {
  return translator.lines.filter((line) => line.includes(TAKEN_OVER)).length;
}

/** What became of the two commands and of what the two folders record, once a signal that was sent would have told. */
async function nowOf(left: Left): Promise<{
  readonly running: readonly boolean[];
  readonly records: readonly (readonly string[])[];
}> {
  await Bun.sleep(SETTLE_MS);
  return {
    running: left.shells.map((shell) => isProcessRunning(shell.pid)),
    records: [await recordsIn(left.one), await recordsIn(left.two)],
  };
}

test("a row id that two folders record is nobody's to the translator that takes one of them over while the other's owner record cannot be read: nothing is signalled, watched or removed", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftBy(world, { rows: [ROW, ROW] });
    const owner = `${left.two.dir}/owner.json`;
    run("chmod", RECORD_OPEN, owner);
    try {
      const next = world.translator({ session: SESSION });
      await taken(next, ASKED, ROW);
      // The take-over has ended, and holds the one folder that says whose it is.
      expect(takenOverBy(next)).toBe(1);
      const { carried } = next.witnesses;
      expect(await carried.stop(ROW)).toEqual({ outcome: "ambiguous" });
      expect(carried.watch(ROW)).toBeUndefined();
      expect(carried.forget(ROW)).toBe(false);
    } finally {
      run("chmod", RECORD_PRIVATE, owner);
    }
    // Nothing was signalled and nothing removed: both commands run, and both folders record what they did.
    expect(await nowOf(left)).toEqual({ running: [true, true], records: left.kept });
  });
});

test("a row is not acted on while a folder that may be its session's cannot be asked, its owner record and its rows both unread, and is not acted on after: the reason is said, and nothing is signalled or removed", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftBy(world, { rows: [ROW, OTHER_ROW] });
    const owner = `${left.two.dir}/owner.json`;
    const rows = `${left.two.dir}/rows`;
    const next = world.translator({ session: SESSION });
    const { carried } = next.witnesses;
    run("chmod", RECORD_OPEN, owner);
    run("chmod", FOLDER_OPEN, rows);
    try {
      await taken(next, ASKED, ROW);
      expect(takenOverBy(next)).toBe(1);
      expect(await carried.stop(ROW)).toEqual({ outcome: "unverified" });
      // Said once, naming what to put right by its path from the recovery root.
      expect(next.lines.filter((line) => line.includes(`task=${ROW}`))).toEqual([
        expect.stringContaining(
          `not known to be the one row of its id (${fromRoot(world, rows)} could not be read`,
        ),
      ]);
      expect(carried.watch(ROW)).toBeUndefined();
      expect(carried.forget(ROW)).toBe(false);
    } finally {
      run("chmod", FOLDER_PRIVATE, rows);
      run("chmod", RECORD_PRIVATE, owner);
    }
    // What could once not be asked proves nothing by reading well later.
    expect(await carried.stop(ROW)).toEqual({ outcome: "unverified" });
    // Nothing was signalled and nothing removed: both commands run, and both folders record what they did.
    expect(await nowOf(left)).toEqual({ running: [true, true], records: left.kept });
  });
});

test("a Stop asked while a take-over has kept one folder and not yet looked at the other waits for the take-over to end, and then finds the row id recorded twice: nothing is signalled or removed", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftBy(world, { rows: [ROW, ROW] });
    const host = hostFolderLease();
    if (host === undefined) {
      throw new Error("this platform has no folder lease");
    }
    // The host's own lease. The second folder's is not given until the test says, as a lease just given back can be
    // refused for a moment; once it is given, the test is told at the moment the take-over asks for it.
    let isWithheld = true;
    let whenAsked: (() => void) | undefined;
    const lease: PathLease = {
      begin: (path: string): ReturnType<PathLease["begin"]> => host.begin(path),
      take: (path: string): ReturnType<PathLease["take"]> => {
        if (path === left.two.dir && isWithheld) {
          return { ok: false, error: { reason: "held", detail: "not given back yet" } };
        }
        if (path === left.two.dir) {
          whenAsked?.();
        }
        return host.take(path);
      },
    };
    const next = world.translator({ session: SESSION, lease });
    await taken(next, ASKED, ROW);
    expect(takenOverBy(next)).toBe(1);
    const { carried } = next.witnesses;

    const stops: ReturnType<typeof carried.stop>[] = [];
    isWithheld = false;
    whenAsked = (): void => {
      // The first folder is held and the second is only now being asked for: the Stop is made here, once.
      if (stops.length === 0) {
        stops.push(carried.stop(ROW));
      }
    };
    await next.witnesses.takeOver(ASKED).taken;
    // The take-over did ask for the second folder, and the Stop made then is the one answered.
    expect(stops).toHaveLength(1);
    expect(await stops[0]).toEqual({ outcome: "ambiguous" });
    expect(carried.watch(ROW)).toBeUndefined();
    expect(carried.forget(ROW)).toBe(false);
    // Nothing was signalled and nothing removed: both commands run, and both folders record what they did.
    expect(await nowOf(left)).toEqual({ running: [true, true], records: left.kept });
  });
});

/**
 * What may lie under a recovery root and records no row, each made beside the two folders left: nothing of it is a
 * folder that could lay claim to a row, so none keeps a row from being stopped.
 */
const STRAYS: readonly { readonly label: string; make(world: CarriedWorld, left: Left): void }[] = [
  { label: "nothing else", make: (): void => undefined },
  {
    label: "a file under a folder's name",
    make: (world: CarriedWorld): void => run("touch", folderNameIn(world)),
  },
  {
    label: "a link, under a folder's name, to a folder that records the row",
    make: (world: CarriedWorld, left: Left): void => run("ln", "-s", left.one.dir, folderNameIn(world)),
  },
  {
    label: "a socket under a folder's name",
    make: (world: CarriedWorld): void => {
      // Bound under a short name, since a socket's path is bounded, and moved to the folder's name: it stays one.
      const bound = Bun.listen({ unix: `${world.root}/s`, socket: { data: (): undefined => undefined } });
      run("mv", `${world.root}/s`, folderNameIn(world));
      bound.stop(true);
    },
  },
  {
    label: "names that are no folder's, a file and an open directory,",
    make: (world: CarriedWorld): void => {
      run("touch", `${world.folders}/.DS_Store`);
      run("mkdir", "-m", FOLDER_OPEN, `${world.folders}/seatd-pipe-launches-old`);
    },
  },
  {
    label:
      "what a writer that ended early left, a folder with no owner record and the row's record not yet in place,",
    make: (world: CarriedWorld): void => {
      const dir = folderNameIn(world);
      run("mkdir", "-m", FOLDER_PRIVATE, dir, `${dir}/rows`);
      run(
        "touch",
        `${dir}/rows/${ROW}.json.${crypto.randomUUID()}.tmp`,
        `${dir}/owner.json.${crypto.randomUUID()}.tmp`,
      );
    },
  },
];

test.each(STRAYS)(
  "with $label beside two folders taken over, a row that no other folder lays claim to is stopped: its own command ends, and the other runs on",
  async ({ make }) => {
    await inCarriedWorld(async (world) => {
      const left = await leftBy(world, { rows: [ROW, OTHER_ROW] });
      make(world, left);
      const next = world.translator({ session: SESSION });
      // Both folders, however long the host takes to give each lease back.
      await waitFor(
        async (): Promise<boolean> => {
          await next.witnesses.takeOver(ASKED).taken;
          return takenOverBy(next) === 2;
        },
        "both folders taken over",
        (): boolean => false,
      );
      const [stopped, other] = left.shells;
      expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
      await stopped.exited;
      expect(stopped.signalCode).toBe("SIGTERM");
      expect(isProcessRunning(other.pid)).toBe(true);
    });
  },
);

test("a directory under a folder's name that is not private may record the row: nothing is done through the row, and what is said names the directory by its path from the recovery root", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftBy(world, { rows: [ROW, OTHER_ROW] });
    const open = folderNameIn(world);
    run("mkdir", "-m", FOLDER_OPEN, open);
    const next = world.translator({ session: SESSION });
    await taken(next, ASKED, ROW);
    expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "unverified" });
    expect(next.lines.filter((line) => line.includes(`task=${ROW}`))).toEqual([
      expect.stringContaining(
        `(${fromRoot(world, open)} is a folder that is not this user's own and private)`,
      ),
    ]);
    // Nothing was signalled and nothing removed: both commands run, and both folders record what they did.
    expect(await nowOf(left)).toEqual({ running: [true, true], records: left.kept });
  });
});

test("a folder that cannot be asked and is proven another session's keeps no row of this session from being stopped", async () => {
  await inCarriedWorld(async (world) => {
    const left = await leftBy(world, { rows: [ROW, OTHER_ROW], of: UNRELATED });
    const rows = `${left.two.dir}/rows`;
    run("chmod", FOLDER_OPEN, rows);
    try {
      const next = world.translator({ session: SESSION });
      await taken(next, ASKED, ROW);
      const [stopped, other] = left.shells;
      // Its rows are not read, and its owner record says whose it is: not this session's.
      expect(await next.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
      await stopped.exited;
      expect(stopped.signalCode).toBe("SIGTERM");
      expect(isProcessRunning(other.pid)).toBe(true);
    } finally {
      run("chmod", FOLDER_PRIVATE, rows);
    }
  });
});
