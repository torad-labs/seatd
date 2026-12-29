import { managed, type SeatdClient } from "@seatd/client/seatd-client";
import { expect } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt, PipeAction } from "@seatd/protocol/pipe-actions.types";
import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Cleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { DEADLINE, managedFixture, type Ready, ready } from "./_managed-pipe.ts";
import { OWN_TURNS } from "./_own-turn-program.ts";
import type { PlainDaemon } from "./_plain-daemon.ts";

const STEP = 25;
type Launch = Extract<ManagedRequest, { op: "launch" }>;
type Names = Pick<Launch, "launchKey" | "session" | "seat">;
type Asked = Pick<PipeAction, "class" | "kind" | "payload">;
const SETUP: Asked = { class: "ordinary", kind: "initialize", payload: {} };

/** A daemon of its own, with the role `gym` beside the host, ended and removed with the test. */
async function ownSessionDaemon(cleanups: Cleanups): Promise<PlainDaemon> {
  const { home, boot } = managedFixture(cleanups);
  return boot(await home(), { [SEATD_VARIABLE.roles.current]: "gym" });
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
async function launchReady(daemon: PlainDaemon, request: Launch): Promise<Ready> {
  unwrap(await managed(daemon.host, request));
  return ready(daemon.host, request.launchKey);
}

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
async function factsNamed(row: Pick<Ready, "directory">, fact: string): Promise<JsonObject[]> {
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
async function factsUntil(row: Pick<Ready, "directory">, fact: string, count: number): Promise<JsonObject[]> {
  const until = Date.now() + DEADLINE;
  do {
    const facts = await factsNamed(row, fact);
    if (facts.length >= count) {
      return facts;
    }
    await Bun.sleep(STEP);
  } while (Date.now() < until);
  throw new Error(`fewer than ${count} ${fact}: ${JSON.stringify(await factsNamed(row, fact))}`);
}
/** How a turn opened by `opener` shows that it ended with `reply`. */
function ended(
  opener: string | null,
  reply: string | null,
  status = "succeeded",
): ReturnType<typeof expect.objectContaining> {
  return expect.objectContaining({ opener, status, reply });
}

export { act, catLaunch, ended, factsNamed, factsUntil, launchReady, ownSessionDaemon, ownTurnsLaunch };
