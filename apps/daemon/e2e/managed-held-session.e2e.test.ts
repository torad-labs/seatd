import { createSeatdClient, managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { type Cleanups, createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { DEADLINE, type Ready, ready, settle } from "./_managed-pipe.ts";
import { act, catLaunch, ended, factsUntil, ownSessionDaemon, ownTurnsLaunch } from "./_own-session.ts";
import { ANSWER, BETWEEN, HOLD, REPLIES } from "./_own-turn-program.ts";
import type { PlainDaemon } from "./_plain-daemon.ts";

/*
 * A session one launch holds is no dead end for a caller that has neither the holder's key nor its episode: words for
 * the session go to its holder, and a launch that finds it held is told both ways through and may name the holder, to
 * end it and start in its place.
 */

const cleanups: Cleanups = createCleanups();
afterEach(cleanups.runAll);
const SESSION = "claude:one";
const FIRST = { launchKey: "first", session: SESSION, seat: "cli-a" } as const;
const SECOND = { launchKey: "second", session: SESSION, seat: "cli-b" } as const;
const DENIED = "BACKEND_DENIED";
/** The characters a pattern reads as more than themselves. */
const SPECIAL: RegExp = /[.*+?^${}()|[\]\\]/gu;

/** What a launch on the session is told while the launch `launchKey` holds it and its receipt says `status`. */
function heldBy(launchKey: string, status: string): string {
  const send = `send it a message with {"op":"send","session":"${SESSION}","id":ID,"text":TEXT}`;
  const takeOver = `launch with "takeOver": "${launchKey}" to end it and start this one`;
  return `session ${SESSION} is held by launch ${launchKey} (${status}): ${send}, or ${takeOver}`;
}
/** The stand-in program launched under `names`, set up, and past the turns it begins by itself after its setup. */
async function quiet(daemon: PlainDaemon, names: Parameters<typeof ownTurnsLaunch>[1]): Promise<Ready> {
  const { host } = daemon;
  unwrap(await managed(host, ownTurnsLaunch(daemon, names)));
  const row = await ready(host, names.launchKey);
  await act(host, row, "setup");
  await factsUntil(row, "turnEnded", REPLIES.length);
  return row;
}
/** A launch's receipt as it is now, asked once. */
async function inspected(host: SeatdClient, launchKey: string): Promise<ManagedLaunch> {
  return unwrap(await managed(host, { op: "inspect", launchKey }));
}
/** `text` as a pattern that matches it alone. */
function literally(text: string): string {
  return text.replace(SPECIAL, "\\$&");
}

test(
  "words for a session reach its holder once under the caller's id, and the answer names the launch they went to",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const id = crypto.randomUUID();
    const words = { op: "send", session: SESSION, id, text: "a person writes" } as const;
    // Nobody holds the session yet. There is nothing to send to, and the answer says what works.
    expect(refusalOf(await managed(host, words))).toEqual({
      error: DENIED,
      reason: `no launch holds session ${SESSION}: launch it first`,
    });
    const row = await quiet(daemon, FIRST);
    // The caller names the session alone. The answer names the launch and the episode the words went to.
    const sent = unwrap(await managed(host, words));
    expect(sent).toMatchObject({
      launchKey: "first",
      episode: row.episode,
      receipt: { id, sender: row.seat },
    });
    // The program answers a person after one more turn of its own.
    const all = [...REPLIES.map((reply) => ended(null, reply)), ended(null, BETWEEN), ended(id, ANSWER)];
    expect(await factsUntil(row, "turnEnded", all.length)).toEqual(all);
    // The same id again is the same input. Its receipt is the first one's, and the program is not given it twice:
    // the next thing it answers is the next message.
    const again = unwrap(await managed(host, words));
    expect(again).toMatchObject({ launchKey: "first", episode: row.episode });
    expect(again.receipt).toMatchObject({ id, sender: row.seat, generation: sent.receipt.generation });
    const next = crypto.randomUUID();
    unwrap(await managed(host, { ...words, id: next, text: "and writes again" }));
    const twice = [...all, ended(null, BETWEEN), ended(next, ANSWER)];
    expect(await factsUntil(row, "turnEnded", twice.length)).toEqual(twice);
    await settle(host, row.episode, "first");
  },
  DEADLINE,
);

test(
  "a launch on a held session ends nothing until it names the holder, and then starts in its place in the same call",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const row = await quiet(daemon, FIRST);
    const second = ownTurnsLaunch(daemon, SECOND);
    // Without the holder's name the refusal says who holds the session and both ways through. Nothing is started,
    // and the holder runs on.
    expect(refusalOf(await managed(host, second))).toEqual({
      error: DENIED,
      reason: heldBy("first", "ready"),
    });
    expect(await inspected(host, "first")).toMatchObject({ status: "ready", episode: row.episode });
    expect(refusalOf(await managed(host, { op: "inspect", launchKey: "second" })).error).toBe(DENIED);
    // With the name the refusal gave, the holder is ended and the new launch starts. Its answer says what it ended,
    // and that no reply ran in it then.
    const taking = { ...second, takeOver: "first" } as const;
    const started = unwrap(await managed(host, taking));
    expect(started).toMatchObject({ launchKey: "second", session: SESSION });
    expect(started.tookOver).toEqual({ launchKey: "first", episode: row.episode, turn: "idle" });
    expect((await inspected(host, "first")).status).toBe("settled");
    const next = await ready(host, "second");
    // Words for the session reach the new holder from here on.
    const words = { op: "send", session: SESSION, id: crypto.randomUUID(), text: "a person writes" } as const;
    expect(unwrap(await managed(host, words))).toMatchObject({ launchKey: "second", episode: next.episode });
    // The same launch again, with the holder's name and without it, is a read: both are given the one receipt, which
    // says nothing of an end, and the new launch runs on.
    const named = unwrap(await managed(host, taking));
    const plain = unwrap(await managed(host, second));
    expect(named).toEqual(plain);
    expect(named).toMatchObject({ launchKey: "second", status: "ready", episode: next.episode });
    expect(named).not.toHaveProperty("tookOver");
    expect(await inspected(host, "second")).toMatchObject({ status: "ready", episode: next.episode });
    await settle(host, next.episode, "second");
  },
  DEADLINE,
);

test(
  "a holder ended in the middle of a reply is said to have been, and the launch that takes its session may take its seat",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const row = await quiet(daemon, FIRST);
    // The program takes this message up and says nothing more: a reply runs, and stays open.
    const id = crypto.randomUUID();
    unwrap(await managed(host, { op: "send", session: SESSION, id, text: HOLD }));
    const opened = await factsUntil(row, "turnOpened", REPLIES.length + 1);
    expect(opened.at(-1)).toEqual(expect.objectContaining({ opener: id }));
    const second = ownTurnsLaunch(daemon, { ...SECOND, seat: FIRST.seat });
    const started = unwrap(await managed(host, { ...second, takeOver: "first" }));
    expect(started.tookOver).toEqual({ launchKey: "first", episode: row.episode, turn: "running" });
    const next = await ready(host, "second");
    expect(next.seat).toBe(FIRST.seat);
    await settle(host, next.episode, "second");
  },
  DEADLINE,
);

test(
  "a launch that names a launch which no longer holds the session ends nothing and is told who holds it now",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    unwrap(await managed(host, catLaunch(daemon, FIRST)));
    const first = await ready(host, "first");
    await settle(host, first.episode, "first");
    unwrap(await managed(host, catLaunch(daemon, { launchKey: "third", session: SESSION, seat: "cli-c" })));
    const held = await ready(host, "third");
    // The caller still names the first holder, as an earlier refusal told it to. Another launch holds the session
    // by now: it is not ended, and the caller is told of it to decide again.
    const second = catLaunch(daemon, SECOND);
    expect(refusalOf(await managed(host, { ...second, takeOver: "first" }))).toEqual({
      error: DENIED,
      reason: heldBy("third", "ready"),
    });
    expect(await inspected(host, "third")).toMatchObject({ status: "ready", episode: held.episode });
    expect(refusalOf(await managed(host, { op: "inspect", launchKey: "second" })).error).toBe(DENIED);
    // Naming the holder as it is now goes through. Raw capture follows no turns, so nothing is said of a reply.
    const started = unwrap(await managed(host, { ...second, takeOver: "third" }));
    expect(started.tookOver).toEqual({ launchKey: "third", episode: held.episode, turn: "unknown" });
    const next = await ready(host, "second");
    // Once nobody holds the session, a launch that still names a holder just goes ahead, and ended nothing.
    await settle(host, next.episode, "second");
    const fourth = catLaunch(daemon, { launchKey: "fourth", session: SESSION, seat: "cli-d" });
    const free = unwrap(await managed(host, { ...fourth, takeOver: "second" }));
    expect(free).toMatchObject({ launchKey: "fourth", session: SESSION });
    expect(free).not.toHaveProperty("tookOver");
    const last = await ready(host, "fourth");
    await settle(host, last.episode, "fourth");
  },
  DEADLINE,
);

test(
  "a launch that names the holder and a seat another launch has is refused for the seat, and ends nothing",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    unwrap(await managed(host, catLaunch(daemon, FIRST)));
    const first = await ready(host, "first");
    const elsewhere = { launchKey: "other", session: "claude:two", seat: "cli-c" } as const;
    unwrap(await managed(host, catLaunch(daemon, elsewhere)));
    const other = await ready(host, "other");
    // The seat is looked at before anything is ended: the holder that was named runs on, and so does the seat's own.
    const second = catLaunch(daemon, { ...SECOND, seat: "cli-c" });
    expect(refusalOf(await managed(host, { ...second, takeOver: "first" }))).toEqual({
      error: DENIED,
      reason: "seat cli-c is held by launch other: inspect that launch, send to it, or retire it first",
    });
    expect(await inspected(host, "first")).toMatchObject({ status: "ready", episode: first.episode });
    expect(await inspected(host, "other")).toMatchObject({ status: "ready", episode: other.episode });
    expect(refusalOf(await managed(host, { op: "inspect", launchKey: "second" })).error).toBe(DENIED);
    await settle(host, first.episode, "first");
    await settle(host, other.episode, "other");
  },
  DEADLINE,
);

test(
  "of two launches that name the same holder at once, one starts in its place and the other is told of that one",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    // Each asks on a connection of its own, so neither waits for the other's answer.
    const beside = unwrap(await createSeatdClient({ socketPath: daemon.socketPath, token: daemon.token }));
    cleanups.add(() => beside.close());
    unwrap(await managed(host, catLaunch(daemon, FIRST)));
    const first = await ready(host, "first");
    const second = { ...catLaunch(daemon, SECOND), takeOver: "first" } as const;
    const third = { ...second, launchKey: "third", seat: "cli-c" } as const;
    const answers = await Promise.all([managed(host, second), managed(beside, third)]);
    const started = answers.flatMap((answer) => {
      if (answer.ok) {
        return [answer.value];
      }
      return [];
    });
    const refused = answers.flatMap((answer) => {
      if (answer.ok) {
        return [];
      }
      return [refusalOf(answer)];
    });
    expect(started.map((receipt) => receipt.session)).toEqual([SESSION]);
    expect(refused.map((refusal) => refusal.error)).toEqual([DENIED]);
    const winner = started.map((receipt) => receipt.launchKey).join();
    const loser = ["second", "third"].filter((key) => key !== winner).join();
    // The one that was refused is named the launch that holds the session now. If it had ended the holder too by
    // then, its refusal says so after that.
    const held = literally(heldBy(winner, "STATUS")).replace("STATUS", "\\w+");
    const after = literally(`; launch first was ended first (episode ${first.episode}, reply `);
    const told = new RegExp(`^${held}(${after}\\w+\\))?$`, "u");
    expect(refused.map((refusal) => refusal.reason)).toEqual([expect.stringMatching(told)]);
    // The holder was ended once, for the launch that started. That one runs on, and the other has no record.
    expect((await inspected(host, "first")).status).toBe("settled");
    const next = await ready(host, winner);
    expect(refusalOf(await managed(host, { op: "inspect", launchKey: loser })).error).toBe(DENIED);
    const words = { op: "send", session: SESSION, id: crypto.randomUUID(), text: "hello" } as const;
    expect(unwrap(await managed(host, words))).toMatchObject({ launchKey: winner, episode: next.episode });
    await settle(host, next.episode, winner);
  },
  DEADLINE,
);

test(
  "words sent straight after a launch wait inside the call until the holder is ready, and reach it",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    unwrap(await managed(host, catLaunch(daemon, FIRST)));
    // Nothing is asked in between: the holder is still starting, and the words are not refused for that.
    const id = crypto.randomUUID();
    const sent = unwrap(await managed(host, { op: "send", session: SESSION, id, text: "hello" }));
    expect(sent).toMatchObject({ launchKey: "first", receipt: { id } });
    const row = await ready(host, "first");
    expect(sent.episode).toBe(row.episode);
    // The same words again are the same input: its receipt is the one on record, under the same id.
    const again = unwrap(await managed(host, { op: "send", session: SESSION, id, text: "hello" }));
    const same = { launchKey: "first", episode: row.episode, receipt: { id, sender: row.seat } };
    expect(again).toMatchObject(same);
    await settle(host, row.episode, "first");
  },
  DEADLINE,
);
