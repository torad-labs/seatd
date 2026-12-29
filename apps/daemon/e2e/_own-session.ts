import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { expect } from "@seatd/host/_seated-tests";
import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Cleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { DEADLINE, type Ready } from "./_managed-pipe.ts";
import { OWN_TURNS } from "./_own-turn-program.ts";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";

/*
 * What the tests of a program's own session share: a daemon that launches with this tree's launcher, the launches
 * they ask for, an action sent to a session, and what the session's journal holds.
 */

const LAUNCHER: string = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const STEP = 25;
type Launch = Extract<ManagedRequest, { op: "launch" }>;
type Names = Pick<Launch, "launchKey" | "session" | "seat">;
type Asked = Pick<PipeAction, "class" | "kind" | "payload">;
const SETUP: Asked = { class: "ordinary", kind: "initialize", payload: {} };

/** A daemon of its own, with the role `gym` beside the host, ended and removed with the test. */
async function ownSessionDaemon(cleanups: Cleanups): Promise<PlainDaemon> {
  const place = await plainPlace("private");
  cleanups.add(() => removePlace(place));
  const daemon = await bootPlainDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
    [SEATD_VARIABLE.roles.current]: "gym",
  });
  cleanups.add(() => daemon.close());
  return daemon;
}
/** A launch of `cat` under raw capture: a session that says nothing by itself. */
function catLaunch(daemon: PlainDaemon, names: Names): Launch {
  const template = {
    id: "cat",
    workspace: "shared",
    cwd: daemon.place.home,
    argv: ["/bin/cat"],
    adapter: "raw",
  } as const;
  return { op: "launch", ...names, template };
}
/** A launch of the stand-in that begins turns itself (`_own-turn-program.ts`), behind the `claude-stream` driver. */
function ownTurnsLaunch(daemon: PlainDaemon, names: Names): Launch {
  const template = {
    id: "claude",
    workspace: "shared",
    cwd: daemon.place.home,
    argv: [process.execPath, OWN_TURNS],
    adapter: "claude-stream",
  } as const;
  return { op: "launch", ...names, template };
}
/** Sends a session one action, fenced as its ready receipt says: its setup request, unless something else is asked. */
async function act(host: SeatdClient, row: Ready, id: string, asked: Asked = SETUP): Promise<ActionReceipt> {
  const action = {
    id,
    source: row.source,
    sender: row.seat,
    expectedChild: row.child,
    expectedGeneration: row.generation,
    ...asked,
  } as const;
  const { launchKey, episode } = row;
  const { receipt } = unwrap(await managed(host, { op: "action", launchKey, episode, action }));
  if (receipt === null) {
    throw new Error(`the action ${id} was given no receipt`);
  }
  return receipt;
}
/** What the journal holds of the facts named `fact`, in order. */
async function factsNamed(row: Pick<Ready, "directory">, fact: string): Promise<unknown[]> {
  const bytes = await Bun.file(`${row.directory}/journal.ndjson`).bytes();
  const { frames } = new PipeStreamV2Decoder().push(bytes);
  return frames.flatMap((frame) => {
    if (frame.kind === "fact" && frame.fact === fact) {
      return [frame.payload];
    }
    return [];
  });
}
/** The facts named `fact` that the journal holds, once there are `count` of them. */
async function factsUntil(row: Pick<Ready, "directory">, fact: string, count: number): Promise<unknown[]> {
  const until = Date.now() + DEADLINE;
  do {
    const facts = await factsNamed(row, fact);
    if (facts.length >= count) {
      return facts;
    }
    await Bun.sleep(STEP);
  } while (Date.now() < until);
  throw new Error(`fewer than ${count} ${fact}: ${JSON.stringify(await factsNamed(row, "turnOpened"))}`);
}
/** How a turn opened by `opener` shows that it ended with `reply`. */
function ended(opener: string | null, reply: string | null, status = "succeeded"): unknown {
  return expect.objectContaining({ opener, status, reply });
}

export { act, catLaunch, ended, factsNamed, factsUntil, ownSessionDaemon, ownTurnsLaunch, STEP };
