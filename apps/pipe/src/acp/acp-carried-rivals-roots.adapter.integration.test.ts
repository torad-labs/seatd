import { afterAll, expect, test } from "bun:test";
import { hostBootId, hostPidDomain, hostProcesses } from "../composition/platform.ts";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { type CarriedWorld, foldersUnder, inCarriedWorld, run } from "./_acp-carried-scene.ts";
import { isProcessRunning, type Launched } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { type ConnectionWitnesses, createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { createGenerations } from "./acp-launch-witness.adapter.ts";

/*
 * What a translator does through a row it holds when a second runtime folder has, at its recovery root's name,
 * something that is no root of this user's: with the real witnesses, hook, shims, leases, shells and the host's own
 * process reads. A translator looks under every runtime folder it is given, and one of them may be shared with other
 * users. What no writer of this build would write under holds no row and keeps none from being stopped; a directory
 * of this user's own that cannot be listed may hold what this user wrote, and keeps every row from being acted on.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
const PASSED_OVER = "is not asked for carried rows";
/** What names a translator's second runtime folder, after `XDG_RUNTIME_DIR`. */
const SECOND_VARIABLE = "TMPDIR";

/** A translator that holds the row, with a second runtime folder beside the world's. */
interface Held {
  readonly witnesses: ConnectionWitnesses;
  /** What the translator logged. */
  readonly lines: readonly string[];
  /** The second runtime folder's recovery root, by its path. */
  readonly root: string;
  /** The row's command. */
  readonly shell: Launched;
}

/**
 * An earlier translator of the session leaves a folder with the row's command running. `make` puts something at the
 * recovery root's name of a second runtime folder, and the next translator is given both runtime folders, as one
 * with `TMPDIR` beside `XDG_RUNTIME_DIR` is. `body` runs once it has taken the row's folder over.
 */
async function besideRoot(
  world: CarriedWorld,
  make: (root: string) => void,
  body: (held: Held) => Promise<void>,
): Promise<void> {
  const first = world.translator({ session: SESSION });
  const shell = await world.serve(first.connect(), { callId: "call-one", rowId: ROW });
  first.witnesses.closeAll();
  const second = `${world.root}/second`;
  run("mkdir", "-m", "700", second);
  const root = foldersUnder(second);
  make(root);
  const lines: string[] = [];
  const witnesses = createConnectionWitnesses({
    env: { ...runtimeEnvOf(world.root), [SECOND_VARIABLE]: second },
    isScheduleDenied: false,
    session: SESSION,
    generations: createGenerations(),
    facts: hostProcesses,
    host: { pidDomain: hostPidDomain(), bootId: hostBootId() },
    log: (line: string): void => {
      lines.push(line);
    },
  });
  try {
    // However long the host takes to give the folder's lease back.
    await waitFor(
      async (): Promise<boolean> => {
        await witnesses.takeOver(ASKED).taken;
        return witnesses.carried.rows().some((row) => row.rowId === ROW);
      },
      "the row's folder taken over",
      (): boolean => false,
    );
    await body({ witnesses, lines, root, shell });
  } finally {
    witnesses.closeAll();
  }
}

/** What may be at a recovery root's name that is no directory, each made at `root`. */
const NO_ROOTS: readonly { readonly label: string; make(root: string, world: CarriedWorld): void }[] = [
  { label: "a file", make: (root: string): void => run("touch", root) },
  {
    label: "a link to the root that the row's own folder is under",
    make: (root: string, world: CarriedWorld): void => run("ln", "-s", world.folders, root),
  },
];

test("a file or a link at a second runtime folder's recovery root's name holds no row: the row is stopped, and the root is said once to be passed over, by its path", async () => {
  for (const { label, make } of NO_ROOTS) {
    await inCarriedWorld(async (world) => {
      await besideRoot(
        world,
        (root: string): void => make(root, world),
        async (held) => {
          expect(await held.witnesses.carried.stop(ROW), label).toEqual({ outcome: "stopped" });
          await held.shell.exited;
          expect(held.shell.signalCode).toBe("SIGTERM");
          // Asked more than once by then, and said once.
          const said = held.lines.filter((line) => line.includes(PASSED_OVER) && line.includes(held.root));
          expect(said, label).toEqual([expect.stringContaining("it is not a directory")]);
        },
      );
    });
  }
});

test("a directory of this user's own that others may enter, at a second runtime folder's recovery root's name, may hold what this user wrote: no row is acted on while it cannot be listed, and what is said names it", async () => {
  await inCarriedWorld(async (world) => {
    await besideRoot(
      world,
      (root: string): void => run("mkdir", "-m", "755", root),
      async (held) => {
        expect(await held.witnesses.carried.stop(ROW)).toEqual({ outcome: "unverified" });
        expect(held.lines.filter((line) => line.includes(`task=${ROW}`))).toEqual([
          expect.stringContaining(`(${held.root} could not be listed)`),
        ]);
        expect(held.lines.some((line) => line.includes(PASSED_OVER) && line.includes(held.root))).toBe(false);
        // Nothing was signalled: the command runs on.
        await Bun.sleep(SETTLE_MS);
        expect(isProcessRunning(held.shell.pid)).toBe(true);
      },
    );
  });
});
