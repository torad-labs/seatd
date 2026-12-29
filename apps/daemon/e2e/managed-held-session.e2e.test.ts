import { createSeatdClient, managed, type SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { type Cleanups, createCleanups } from "./_cleanups.ts";
import { refusalOf, unwrap } from "./_harness.ts";
import { DEADLINE, type Ready, ready, settle } from "./_managed-pipe.ts";
import {
  act,
  catLaunch,
  ended,
  factsUntil,
  launchReady,
  ownSessionDaemon,
  ownTurnsLaunch,
} from "./_own-session.ts";
import { ANSWER, BETWEEN, HOLD, REPLIES } from "./_own-turn-program.ts";
import type { PlainDaemon } from "./_plain-daemon.ts";

const cleanups: Cleanups = createCleanups();
afterEach(cleanups.runAll);
const SESSION = "claude:one";
const FIRST = { launchKey: "first", session: SESSION, seat: "cli-a" } as const;
const SECOND = { launchKey: "second", session: SESSION, seat: "cli-b" } as const;
const DENIED = "BACKEND_DENIED";
const SPECIAL: RegExp = /[.*+?^${}()|[\]\\]/gu;

function heldBy(launchKey: string, status: string): string {
  const send = `send it a message with {"op":"send","session":"${SESSION}","id":ID,"text":TEXT}`;
  const takeOver = `launch with "takeOver": "${launchKey}" to end it and start this one`;
  return `session ${SESSION} is held by launch ${launchKey} (${status}): ${send}, or ${takeOver}`;
}
/** Wait out the turns the program starts on its own after setup. */
async function quiet(daemon: PlainDaemon): Promise<Ready> {
  const row = await launchReady(daemon, ownTurnsLaunch(daemon, FIRST));
  await act(daemon.host, row, "setup");
  await factsUntil(row, "turnEnded", REPLIES.length);
  return row;
}
async function inspected(host: SeatdClient, launchKey: string): Promise<ManagedLaunch> {
  return unwrap(await managed(host, { op: "inspect", launchKey }));
}
function literally(text: string): string {
  return text.replace(SPECIAL, "\\$&");
}

test(
  "send identifies the holder and delivers a message only once per id",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const id = crypto.randomUUID();
    const words = { op: "send", session: SESSION, id, text: "a person writes" } as const;
    expect(refusalOf(await managed(host, words))).toEqual({
      error: DENIED,
      reason: `no launch holds session ${SESSION}: launch it first`,
    });
    const row = await quiet(daemon);
    const sent = unwrap(await managed(host, words));
    expect(sent).toMatchObject({
      launchKey: "first",
      episode: row.episode,
      receipt: { id, sender: row.seat },
    });
    // The program answers a person after one more turn of its own.
    const all = [...REPLIES.map((reply) => ended(null, reply)), ended(null, BETWEEN), ended(id, ANSWER)];
    expect(await factsUntil(row, "turnEnded", all.length)).toEqual(all);
    // A second delivery would displace the next message's reply in the journal.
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
  "takeover requires the current holder's key and replay does not repeat the takeover",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const row = await quiet(daemon);
    const second = ownTurnsLaunch(daemon, SECOND);
    expect(refusalOf(await managed(host, second))).toEqual({
      error: DENIED,
      reason: heldBy("first", "ready"),
    });
    expect(await inspected(host, "first")).toMatchObject({ status: "ready", episode: row.episode });
    expect(refusalOf(await managed(host, { op: "inspect", launchKey: "second" })).error).toBe(DENIED);
    const taking = { ...second, takeOver: "first" } as const;
    const started = unwrap(await managed(host, taking));
    expect(started).toMatchObject({ launchKey: "second", session: SESSION });
    expect(started.tookOver).toEqual({ launchKey: "first", episode: row.episode, turn: "idle" });
    expect((await inspected(host, "first")).status).toBe("settled");
    const next = await ready(host, "second");
    // Words for the session reach the new holder from here on.
    const words = { op: "send", session: SESSION, id: crypto.randomUUID(), text: "a person writes" } as const;
    expect(unwrap(await managed(host, words))).toMatchObject({ launchKey: "second", episode: next.episode });
    // Only the call that ended the holder reports tookOver.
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
  "takeover reports an interrupted reply and can reuse the holder's seat",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const row = await quiet(daemon);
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
  "a stale takeover key cannot end a new holder but does not block a free session",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const first = await launchReady(daemon, catLaunch(daemon, FIRST));
    await settle(host, first.episode, "first");
    const third = catLaunch(daemon, { launchKey: "third", session: SESSION, seat: "cli-c" });
    const held = await launchReady(daemon, third);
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
  "an occupied destination seat prevents takeover without ending either launch",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    const first = await launchReady(daemon, catLaunch(daemon, FIRST));
    const elsewhere = { launchKey: "other", session: "claude:two", seat: "cli-c" } as const;
    const other = await launchReady(daemon, catLaunch(daemon, elsewhere));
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
  "one concurrent takeover wins and the refusal names the winner",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    // Each asks on a connection of its own, so neither waits for the other's answer.
    const beside = unwrap(await createSeatdClient({ socketPath: daemon.socketPath, token: daemon.token }));
    cleanups.add(() => beside.close());
    const first = await launchReady(daemon, catLaunch(daemon, FIRST));
    const second = { ...catLaunch(daemon, SECOND), takeOver: "first" } as const;
    const third = { ...second, launchKey: "third", seat: "cli-c" } as const;
    let [started, denied] = await Promise.all([managed(host, second), managed(beside, third)]);
    let loser: string = third.launchKey;
    if (!started.ok) {
      loser = second.launchKey;
      [started, denied] = [denied, started];
    }
    const { session, launchKey: winner } = unwrap(started);
    const refused = refusalOf(denied);
    expect(session).toBe(SESSION);
    expect(refused.error).toBe(DENIED);
    // Both calls may have ended the original holder before one reserved the session.
    const held = literally(heldBy(winner, "STATUS")).replace("STATUS", "\\w+");
    const after = literally(`; launch first was ended first (episode ${first.episode}, reply `);
    const told = new RegExp(`^${held}(${after}\\w+\\))?$`, "u");
    expect(refused.reason).toMatch(told);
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
  "send immediately after launch waits for readiness",
  async () => {
    const daemon = await ownSessionDaemon(cleanups);
    const { host } = daemon;
    unwrap(await managed(host, catLaunch(daemon, FIRST)));
    // Send without waiting for readiness.
    const words = { op: "send", session: SESSION, id: crypto.randomUUID(), text: "hello" } as const;
    const sent = unwrap(await managed(host, words));
    const row = await ready(host, "first");
    const same = { launchKey: "first", episode: row.episode, receipt: { id: words.id, sender: row.seat } };
    expect(sent).toMatchObject(same);
    expect(unwrap(await managed(host, words))).toMatchObject(same);
    await settle(host, row.episode, "first");
  },
  DEADLINE,
);
