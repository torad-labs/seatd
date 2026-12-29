import { createSeatdClient, managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import { type Cleanups, createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { DEADLINE, type Ready, ready, settle } from "./_managed-pipe.ts";
import {
  act,
  catLaunch,
  ended,
  factsNamed,
  factsUntil,
  ownSessionDaemon,
  ownTurnsLaunch,
  STEP,
} from "./_own-session.ts";
import { ANSWER, BETWEEN, HOLD, REPLIES } from "./_own-turn-program.ts";
import type { PlainDaemon } from "./_plain-daemon.ts";
import { PROGRAM } from "./_setup-program.ts";

/*
 * A program's own session has one launch, whose refusal says who holds it and what its caller can do, and a program
 * that speaks Claude Code's stream is sent its setup request once, however many ask. What a caller does about a
 * session it finds held is in `managed-held-session.e2e.test.ts`.
 */

const cleanups: Cleanups = createCleanups();
afterEach(cleanups.runAll);
const SESSION = "claude:one";
/** How the refusal of the message `one` begins, before the launcher's reason and the program's words. */
const REFUSED_ONE: RegExp = /^launch claude:one refused message one: .*already initialized$/u;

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
function initialize(host: SeatdClient, row: Ready, id: string): Promise<ActionReceipt> {
  return act(host, row, id);
}
/** Sends the session a person's words, under an id of their own. */
async function say(host: SeatdClient, row: Ready, text: string): Promise<string> {
  const id = crypto.randomUUID();
  await act(host, row, id, { class: "ordinary", kind: "input", payload: { text } });
  return id;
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
function setupFacts(row: Ready): Promise<unknown[]> {
  return factsNamed(row, "setup");
}

test(
  "a session one launch holds starts nothing under another key, and the refusal says who holds it and both ways through",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const held = catLaunch(daemon, { launchKey: "first", session: SESSION, seat: "cli-a" });
    unwrap(await managed(host, held));
    const row = await ready(host, "first");
    const again = catLaunch(daemon, { launchKey: "second", session: SESSION, seat: "cli-b" });
    const send = `send it a message with {"op":"send","session":"${SESSION}","id":ID,"text":TEXT}`;
    const takeOver = 'launch with "takeOver": "first" to end it and start this one';
    expect(refusalOf(await managed(host, again))).toEqual({
      error: "BACKEND_DENIED",
      reason: `session ${SESSION} is held by launch first (ready): ${send}, or ${takeOver}`,
    });
    // A seat alone that is taken is no session to send to or take over: the launch names another seat.
    const sameSeat = catLaunch(daemon, { launchKey: "second", session: "claude:two", seat: "cli-a" });
    expect(refusalOf(await managed(host, sameSeat)).reason).toBe(
      "seat cli-a is held by launch first: inspect that launch, send to it, or retire it first",
    );
    // Another owner is told that it is held, and not the key of a launch that is not its own.
    const token = (await Bun.file(`${daemon.place.root}/gym.token`).text()).trim();
    const role = unwrap(await createSeatdClient({ socketPath: daemon.socketPath, token }));
    cleanups.add(() => role.close());
    const theirs = catLaunch(daemon, { launchKey: "theirs", session: SESSION, seat: "cli-c" });
    const notTheirs = `session ${SESSION} is held by another owner's launch`;
    expect(refusalOf(await managed(role, theirs)).reason).toBe(notTheirs);
    // Naming the holder changes nothing for them, and neither can they send to it.
    expect(refusalOf(await managed(role, { ...theirs, takeOver: "first" })).reason).toBe(notTheirs);
    const words = { op: "send", session: SESSION, id: "theirs", text: "hello" } as const;
    expect(refusalOf(await managed(role, words)).reason).toBe(notTheirs);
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
    const daemon = await ownSessionDaemon(cleanups);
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
    const daemon = await ownSessionDaemon(cleanups);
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
    // An id whose receipt says refused is a refusal to whoever sends words under it, in the program's own words, and
    // nothing more reaches the program for it.
    const again = { op: "send", session: SESSION, id: "one", text: "hello" } as const;
    expect(refusalOf(await managed(host, again))).toEqual({
      error: "BACKEND_DENIED",
      reason: expect.stringMatching(REFUSED_ONE),
    });
    expect(await Bun.file(notes).text()).toBe("one\ntwo\n");
    await settle(host, row.episode, SESSION);
  },
  DEADLINE,
);

test(
  "a turn the program begins is opened and ended by its own result, also while a person's waits, and a silent one can be stopped",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const names = { launchKey: SESSION, session: SESSION, seat: "cli" };
    unwrap(await managed(host, ownTurnsLaunch(daemon, names)));
    const row = await ready(host, SESSION);
    // Its setup is what a plugin's prompts follow: the program then says two turns that no input opened.
    await initialize(host, row, "one");
    const [first = "", second = ""] = REPLIES;
    // The first turn's result comes by again while the second runs, and ends nothing a second time.
    const own = [ended(null, first), ended(null, second)];
    expect(await factsUntil(row, "turnEnded", own.length)).toEqual(own);
    // A person's words wait while the program runs one more turn of its own, and are then answered in theirs.
    const input = await say(host, row, "a person writes");
    const all = [...own, ended(null, BETWEEN), ended(input, ANSWER)];
    expect(await factsUntil(row, "turnEnded", all.length)).toEqual(all);
    // A turn is open from the line that says the program took the message up, before a word answers it: it can be
    // stopped while the model is still silent.
    const held = await say(host, row, HOLD);
    const opened = await factsUntil(row, "turnOpened", all.length + 1);
    const openers = [null, null, null, input, held].map((opener) => expect.objectContaining({ opener }));
    expect(opened).toEqual(openers);
    const { turn } = JSON.parse(JSON.stringify(opened.at(-1)));
    await act(host, row, "stop", { class: "control", kind: "interrupt", payload: { turn } });
    const last = await factsUntil(row, "turnEnded", all.length + 1);
    expect(last).toEqual([...all, ended(held, null, "interrupted")]);
    await settle(host, row.episode, SESSION);
  },
  DEADLINE,
);
