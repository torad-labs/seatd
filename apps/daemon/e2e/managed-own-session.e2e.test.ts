import { createSeatdClient, managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ManagedRequest } from "@seatd/protocol/managed-pipes";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { PipeStreamV2Decoder } from "@seatd/protocol/pipe-stream";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { DEADLINE, type Ready, ready, settle } from "./_managed-pipe.ts";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";
import { PROGRAM } from "./_setup-program.ts";

/*
 * A program's own session has one launch, whose refusal says who holds it, and a program that speaks Claude Code's
 * stream is sent its setup request once, however many ask.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const STEP = 25;
const SESSION = "claude:one";
type Launch = Extract<ManagedRequest, { op: "launch" }>;

async function booted(): Promise<PlainDaemon> {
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
function launchOf(daemon: PlainDaemon, names: Pick<Launch, "launchKey" | "session" | "seat">): Launch {
  const template = {
    id: "cat",
    workspace: "shared",
    cwd: daemon.place.home,
    argv: ["/bin/cat"],
    adapter: "raw",
  } as const;
  return { op: "launch", ...names, template };
}
/** A stand-in program behind the `claude-stream` driver, which answers its setup once `go` exists. */
async function setupSession(
  daemon: PlainDaemon,
  words?: string,
): Promise<{ readonly row: Ready; readonly notes: string; readonly go: string }> {
  const [notes, go] = [`${daemon.place.home}/notes`, `${daemon.place.home}/go`];
  const argv = [process.execPath, PROGRAM, notes, go];
  if (words !== undefined) {
    argv.push(words);
  }
  const template = {
    id: "claude",
    workspace: "shared",
    cwd: daemon.place.home,
    argv,
    adapter: "claude-stream",
  } as const;
  const asked = { op: "launch", launchKey: SESSION, session: SESSION, seat: "cli", template } as const;
  unwrap(await managed(daemon.host, asked));
  return { row: await ready(daemon.host, SESSION), notes, go };
}
async function initialize(host: SeatdClient, row: Ready, id: string): Promise<ActionReceipt> {
  const action = {
    id,
    source: row.source,
    sender: row.seat,
    expectedChild: row.child,
    expectedGeneration: row.generation,
    class: "ordinary",
    kind: "initialize",
    payload: {},
  } as const;
  const sent = await managed(host, { op: "action", launchKey: SESSION, episode: row.episode, action });
  const { receipt } = unwrap(sent);
  if (receipt === null) {
    throw new Error(`the setup ${id} was given no receipt`);
  }
  return receipt;
}
async function outcomeFor(host: SeatdClient, id: string): Promise<ActionReceipt> {
  const until = Date.now() + DEADLINE;
  do {
    const { receipt } = unwrap(await managed(host, { op: "lookup", launchKey: SESSION, id }));
    if (receipt !== null && receipt.outcome !== "accepted" && receipt.outcome !== "uncertain") {
      return receipt;
    }
    await Bun.sleep(STEP);
  } while (Date.now() < until);
  throw new Error(`the setup ${id} was never settled`);
}
/** What the journal says the program answered to each setup request. */
async function setupFacts(row: Ready): Promise<unknown[]> {
  const bytes = await Bun.file(`${row.directory}/journal.ndjson`).bytes();
  const { frames } = new PipeStreamV2Decoder().push(bytes);
  return frames.flatMap((frame) => {
    if (frame.kind === "fact" && frame.fact === "setup") {
      return [frame.payload];
    }
    return [];
  });
}

test(
  "a session one launch holds starts nothing under another key, and the refusal says who holds it",
  async () => {
    const daemon = await booted();
    const { host } = daemon;
    const held = launchOf(daemon, { launchKey: "first", session: SESSION, seat: "cli-a" });
    unwrap(await managed(host, held));
    const row = await ready(host, "first");
    const whatToDo = "inspect that launch, send to it, or retire it first";
    const again = launchOf(daemon, { launchKey: "second", session: SESSION, seat: "cli-b" });
    expect(refusalOf(await managed(host, again))).toEqual({
      error: "BACKEND_DENIED",
      reason: `session ${SESSION} is held by launch first: ${whatToDo}`,
    });
    const sameSeat = launchOf(daemon, { launchKey: "second", session: "claude:two", seat: "cli-a" });
    expect(refusalOf(await managed(host, sameSeat)).reason).toBe(
      `seat cli-a is held by launch first: ${whatToDo}`,
    );
    // Another owner is told that it is held, and not the key of a launch that is not its own.
    const token = (await Bun.file(`${daemon.place.root}/gym.token`).text()).trim();
    const role = unwrap(await createSeatdClient({ socketPath: daemon.socketPath, token }));
    cleanups.add(() => role.close());
    const theirs = launchOf(daemon, { launchKey: "theirs", session: SESSION, seat: "cli-c" });
    expect(refusalOf(await managed(role, theirs)).reason).toBe(
      `session ${SESSION} is held by another owner's launch`,
    );
    // Nothing was started for any of them, and the holder asked again is given its own receipt.
    expect(unwrap(await managed(host, held))).toMatchObject({ status: "ready", episode: row.episode });
    expect(refusalOf(await managed(host, { op: "inspect", launchKey: "second" })).error).toBe(
      "BACKEND_DENIED",
    );
    // Once the holder is retired, the session is free for another key.
    await settle(host, row.episode, "first");
    expect(unwrap(await managed(host, again)).session).toBe(SESSION);
    const next = await ready(host, "second");
    await settle(host, next.episode, "second");
  },
  DEADLINE,
);

test(
  "the setup request reaches the program once, and everyone who asked is told its yes",
  async () => {
    const daemon = await booted();
    const { host } = daemon;
    const { row, notes, go } = await setupSession(daemon);
    // Both ask before the program answers. Neither is settled by being asked.
    const unsettled = ["accepted", "uncertain"];
    expect(unsettled).toContain((await initialize(host, row, "one")).outcome);
    expect(unsettled).toContain((await initialize(host, row, "two")).outcome);
    await Bun.write(go, "");
    expect(await outcomeFor(host, "one")).toMatchObject({ outcome: "applied" });
    expect(await outcomeFor(host, "two")).toMatchObject({ outcome: "applied" });
    // After its yes, whoever asks is told so at once, and the program is not asked again.
    await initialize(host, row, "three");
    expect(await outcomeFor(host, "three")).toMatchObject({ outcome: "applied" });
    expect(await Bun.file(notes).text()).toBe("one\n");
    // The program said its yes twice. Each request is settled once, and its fact holds the yes alone.
    expect(await setupFacts(row)).toEqual([
      { status: "ready", action: "one" },
      { status: "ready", action: "two" },
      { status: "ready", action: "three" },
    ]);
    await settle(host, row.episode, SESSION);
  },
  DEADLINE,
);

test(
  "a setup the program refuses is refused in the program's own words, and may be asked again",
  async () => {
    const daemon = await booted();
    const { host } = daemon;
    const words = "already initialized";
    const { row, notes, go } = await setupSession(daemon, words);
    await Bun.write(go, "");
    await initialize(host, row, "one");
    expect(await outcomeFor(host, "one")).toMatchObject({ outcome: "refused", detail: words });
    await initialize(host, row, "two");
    expect(await outcomeFor(host, "two")).toMatchObject({ outcome: "refused", detail: words });
    expect(await Bun.file(notes).text()).toBe("one\ntwo\n");
    expect(await setupFacts(row)).toEqual([
      { status: "failed", action: "one", detail: words },
      { status: "failed", action: "two", detail: words },
    ]);
    await settle(host, row.episode, SESSION);
  },
  DEADLINE,
);
