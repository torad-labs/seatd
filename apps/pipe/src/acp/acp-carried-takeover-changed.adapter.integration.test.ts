import { afterAll, expect, test } from "bun:test";
import { LAUNCHER, NO_ONE } from "./_acp-carried-fixtures.ts";
import { atNextTurn, ownerAs, putSessionId, tellingLease } from "./_acp-carried-gate.ts";
import {
  type CarriedWorld,
  inCarriedWorld,
  rowsOf,
  run,
  servingIn,
  type Translator,
  taken,
} from "./_acp-carried-scene.ts";
import { isProcessRunning, type Launched } from "./_acp-launch-witness-scene.ts";
import { endOwned, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";

/*
 * What a take-over does with a folder whose owner record changes after the take-over read it and before it keeps the
 * folder, with the real witnesses, hook, shims, shells, the host's own lease and process reads. A take-over reads a
 * folder's rows over more than one turn of the event loop, and what it decided on at the first is asked again at the
 * one that commits: an owner record that reads otherwise then, or cannot be read, is never written over, and the
 * folder is left as it is, not held, so the session its record names now may still take it. Desktop is still shown its
 * rows, each as a row whose state is not known, and a Stop of one is refused as unverified.
 */

afterAll(endOwned);

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** Long enough for a signal that was sent to have ended the shell. */
const SETTLE_MS = 300;
const CHANGED = "changed while the folder was being taken over";
const UNVERIFIED = "State unknown: it could not be verified whether this command still runs.";

/** A folder an earlier translator left with one command running, and the translator that then asked for it. */
interface Asked {
  readonly dir: string;
  readonly shell: Launched;
  readonly next: Translator;
  /** What the owner record read as once `change` was made. */
  readonly changedTo: string | undefined;
}

/**
 * An earlier translator of the session leaves a folder with the row's command running, and the next one takes over
 * what the session left. `change` is made to the folder once: at the turn of the event loop after the take-over was
 * given the folder's lease, so after it read the owner record and before it has read the folder's rows through.
 */
async function askedFor(world: CarriedWorld, change: (dir: string) => void): Promise<Asked> {
  const { first, witness, shell } = await servingIn(world, { session: SESSION, rowId: ROW });
  first.witnesses.closeAll();
  const { dir } = witness;
  let isGiven = false;
  let changedTo: string | undefined;
  const lease = tellingLease(dir, (): void => {
    if (!isGiven) {
      isGiven = true;
      atNextTurn((): void => {
        change(dir);
        changedTo = ownerAs(dir);
      });
    }
  });
  const next = world.translator({ session: SESSION, lease });
  // However long the host takes to give the folder's lease back.
  await waitFor(
    async (): Promise<boolean> => {
      await next.witnesses.takeOver(ASKED).taken;
      return isGiven;
    },
    "the folder's lease given to the take-over",
    (): boolean => false,
  );
  return { dir, shell, next, changedTo };
}

/** The take-over read the record as its session's and found it otherwise as it would have kept the folder: it left it. */
async function shownAsLeft({ dir, next, changedTo }: Asked): Promise<Record<string, unknown>> {
  const { carried } = next.witnesses;
  const said = next.lines.filter((line) => line.includes(CHANGED)).length;
  const left = { rows: rowsOf(next), state: await carried.stateOf(ROW), stop: await carried.stop(ROW) };
  // A later start finds the folder as it was left, and leaves it so.
  await next.witnesses.takeOver(ASKED).swept;
  return {
    said,
    ...left,
    later: rowsOf(next),
    isAsChanged: changedTo !== undefined && ownerAs(dir) === changedTo,
  };
}

const LEFT: Record<string, unknown> = {
  said: 1,
  rows: [ROW],
  state: { kind: "unresolved", words: UNVERIFIED },
  stop: { outcome: "unverified" },
  later: [ROW],
  isAsChanged: true,
};

test("a folder whose owner record is opened to others after a take-over read it is not taken over: the record is left as it then is, its row is shown as unknown and its Stop refused, and its command is sent nothing", async () => {
  await inCarriedWorld(async (world) => {
    const asked = await askedFor(world, (dir: string): void => run("chmod", "644", `${dir}/owner.json`));
    expect(await shownAsLeft(asked)).toEqual(LEFT);
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(asked.shell.pid)).toBe(true);
  });
});

test("a folder whose owner record comes to name another session after a take-over read it is left to that session: here its row is unknown and not stopped, and there it is held and stopped", async () => {
  await inCarriedWorld(async (world) => {
    const asked = await askedFor(world, (dir: string): void => putSessionId(dir, "session-b"));
    expect(await shownAsLeft(asked)).toEqual(LEFT);
    await Bun.sleep(SETTLE_MS);
    expect(isProcessRunning(asked.shell.pid)).toBe(true);
    const theirs = world.translator({ session: { id: "session-b", launcher: LAUNCHER } });
    await taken(theirs, { ...NO_ONE, resumeId: "session-b", launcher: LAUNCHER }, ROW);
    expect(await theirs.witnesses.carried.stop(ROW)).toEqual({ outcome: "stopped" });
    await asked.shell.exited;
    expect(asked.shell.signalCode).toBe("SIGTERM");
  });
});
