import { expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createPipeInputs, PIPE_GONE_AFTER_MS, PIPE_HOLD_MS } from "./seat-pipe-input.service.ts";
import type { SentLineOptions } from "./seat-pipe-input.types.ts";
import {
  PIPE_REPLACE_WINDOW_MS,
  PIPE_TAKE_WINDOW_MS,
  PIPE_WRITE_WINDOW_MS,
} from "./seat-pipe-line.service.ts";

/** A seat token's length, 32 bytes in hex. */
const TOKEN_DIGITS = 64;
const TOKEN = "a".repeat(TOKEN_DIGITS);
const NEXT_TOKEN = "b".repeat(TOKEN_DIGITS);
const LINE = '{"type":"user","message":{"role":"user","content":"his own words"}}';
/** The session the seat's process runs, the one before it, and the one that takes its name after it. */
const SESSION = episodeIdOf("seat_100");
const NEXT_SESSION = episodeIdOf("seat_101");
const SENT: SentLineOptions = { session: SESSION };

function episodeIdOf(seatId: string): EpisodeId {
  const parsed = parseSeatId(seatId);
  if (parsed === undefined) {
    throw new Error(seatId);
  }
  return parsed;
}

function seatNamed(name: string): SeatName {
  const parsed = parseSeatName(name);
  if (!parsed.ok) {
    throw new Error(name);
  }
  return parsed.value;
}

interface Lanes {
  readonly inputs: ReturnType<typeof createPipeInputs>;
  advance(ms: number): void;
  /** The seat's process is replaced by one under `token`, as when a new session takes the name. */
  replace(token: string): void;
}

function lanes(generation = "first"): Lanes {
  const clock = createManualClock(0);
  let running = { token: TOKEN, session: SESSION };
  const inputs = createPipeInputs({
    clock,
    generation,
    quiesced: new AbortController().signal,
    runningOf: () => running,
  });
  return {
    inputs,
    advance: (ms: number): void => clock.advance(ms),
    replace: (token: string): void => {
      running = { token, session: NEXT_SESSION };
    },
  };
}

const seat = seatNamed("desktop-session");

/** An ask by the seat's launcher under `token`. */
function ask(world: Lanes, token: string = TOKEN, written?: string): ReturnType<Lanes["inputs"]["take"]> {
  return world.inputs.take(seat, { token, written });
}

/** The acknowledgement doubles as the next poll. It must not receive the acknowledged line again. */
function acknowledge(world: Lanes, id: string): ReturnType<typeof ask> {
  const next = ask(world, TOKEN, id);
  world.advance(PIPE_HOLD_MS);
  return next;
}

/** The line an ask was answered with; the test fails when it was answered with none. */
async function lineOf(asked: ReturnType<Lanes["inputs"]["take"]>): Promise<{ id: string; line: string }> {
  const taken = await asked;
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the ask was answered with no line");
  }
  return taken.value;
}

test("a paused launcher times out for one offer, then refuses immediately once gone", async () => {
  const world = lanes();
  const asking = ask(world);
  world.advance(PIPE_HOLD_MS);
  expect(await asking).toEqual({ ok: true, value: undefined });
  expect(await ask(world, NEXT_TOKEN)).toMatchObject({ ok: false });
  const offered = world.inputs.offer(seat, LINE, SENT);
  world.advance(PIPE_TAKE_WINDOW_MS - 1);
  expect(await Promise.race([offered, Promise.resolve("offered")])).toBe("offered");
  world.advance(1);
  expect(await offered).toMatchObject({
    kind: "notTaken",
    wait: "launcher-not-asking",
    reason: expect.stringContaining("within"),
  });
  world.advance(PIPE_GONE_AFTER_MS - PIPE_TAKE_WINDOW_MS);
  expect(world.inputs.isReady(seat)).toBe(true);
  world.advance(1);
  expect(world.inputs.isReady(seat)).toBe(false);
  expect(await world.inputs.offer(seat, LINE, SENT)).toMatchObject({
    kind: "notTaken",
    wait: "launcher-not-asking",
    reason: expect.stringContaining("has not asked"),
  });
});

test("only an asking launcher can take a line; a lost handoff replays unchanged until acknowledged", async () => {
  const world = lanes();
  expect(await world.inputs.offer(seat, LINE, SENT)).toMatchObject({
    kind: "notTaken",
    wait: "launcher-not-asking",
    reason: "the seat's launcher has never asked for input, so it carries none",
  });
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  const lost = await lineOf(asking);
  expect(lost.line).toBe(LINE);
  const again = await lineOf(ask(world));
  expect(again).toEqual(lost);
  expect(await acknowledge(world, again.id)).toEqual({ ok: true, value: undefined });
  expect(await offered).toEqual({ kind: "written" });
});

test("a new session never gets the line of the one before it, nor one sent to that session or to none", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  await lineOf(asking);
  expect(world.inputs.sessionOf(seat)).toBe(SESSION);
  world.replace(NEXT_TOKEN);
  expect(world.inputs.sessionOf(seat)).toBe(NEXT_SESSION);
  const next = ask(world, NEXT_TOKEN);
  expect(await offered).toEqual({ kind: "takenUnconfirmed" });
  world.advance(PIPE_HOLD_MS);
  expect(await next).toEqual({ ok: true, value: undefined });

  for (const session of [SESSION, undefined]) {
    const asked = ask(world, NEXT_TOKEN);
    const stray = world.inputs.offer(seat, LINE, { session });
    world.advance(PIPE_HOLD_MS);
    // The launcher's ask settles first: handed the line, it fails here at once rather than waiting out a write.
    expect(await asked, String(session)).toEqual({ ok: true, value: undefined });
    expect(await stray, String(session)).toMatchObject({ kind: "notTaken" });
    expect(await stray, String(session)).not.toHaveProperty("wait");
  }
});

test("a late written ack cannot settle a new daemon’s line even when both start at the same time", async () => {
  const before = lanes();
  const asking = ask(before);
  const interrupted = before.inputs.offer(seat, LINE, SENT);
  const old = await lineOf(asking);
  const after = lanes("second");
  const first = ask(after);
  const offered = after.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(first);
  expect(handed.id).not.toBe(old.id);
  const stillOffered = await lineOf(ask(after, TOKEN, old.id));
  expect(stillOffered).toEqual(handed);
  expect(await acknowledge(after, handed.id)).toEqual({ ok: true, value: undefined });
  before.advance(PIPE_WRITE_WINDOW_MS);
  expect(await interrupted).toEqual({ kind: "takenUnconfirmed" });
  expect(await offered).toEqual({ kind: "written" });
});

test("an ask whose connection closed is never handed a line, which waits for the launcher's next ask", async () => {
  const world = lanes();
  const lost = new AbortController();
  const asking = world.inputs.take(seat, { token: TOKEN, written: undefined, connectionLost: lost.signal });
  lost.abort();
  expect(await asking).toEqual({ ok: true, value: undefined });
  const offered = world.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(ask(world));
  expect(await acknowledge(world, handed.id)).toEqual({ ok: true, value: undefined });
  expect(await offered).toEqual({ kind: "written" });
});

test("an unwritten line returns its own reason and never blocks the next handoff", async () => {
  const world = lanes();
  const asking = ask(world);
  const failed = world.inputs.offer(seat, LINE, SENT);
  const first = await lineOf(asking);
  expect(await world.inputs.take(seat, { token: TOKEN, written: undefined, unwritten: first.id })).toEqual({
    ok: true,
    value: undefined,
  });
  expect(await failed).toMatchObject({ kind: "notTaken" });
  expect(await failed).not.toHaveProperty("wait");
  const retry = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(retry);
  expect(handed.id).not.toBe(first.id);
  const why = "a clear typed in the session runs first";
  expect(
    await world.inputs.take(seat, {
      token: TOKEN,
      written: undefined,
      unwritten: handed.id,
      unwrittenReason: why,
    }),
  ).toEqual({ ok: true, value: undefined });
  expect(await offered).toEqual({ kind: "notTaken", reason: why, isHandedBack: true, wait: "launcher-busy" });
  const askingAgain = ask(world);
  const next = world.inputs.offer(seat, LINE, SENT);
  const again = await lineOf(askingAgain);
  expect(await acknowledge(world, again.id)).toEqual({ ok: true, value: undefined });
  expect(await next).toEqual({ kind: "written" });
});

test("a line pinned to a program a switch replaced waits for the next one, handed over or not", async () => {
  const before = { childId: "child-a" };
  const after = { childId: "child-b" };
  for (const isHanded of [true, false]) {
    const world = lanes();
    const { inputs } = world;
    const asking = inputs.take(seat, { token: TOKEN, written: undefined, ...before, replacement: 0 });
    if (!isHanded) {
      world.advance(PIPE_HOLD_MS);
      await asking;
    }
    const offered = inputs.offer(seat, LINE, { ...SENT, target: before });
    let unwritten: string | undefined;
    inputs.beganReplacing(seat, TOKEN, { replacement: 1, keepsConversation: true });
    if (isHanded) {
      ({ id: unwritten } = await lineOf(asking));
      world.advance(PIPE_WRITE_WINDOW_MS);
      world.advance(PIPE_WRITE_WINDOW_MS);
    }
    inputs.endedReplacing(seat, TOKEN, { replacement: 1 });
    const next = inputs.take(seat, {
      token: TOKEN,
      written: undefined,
      unwritten,
      ...after,
      replacement: 1,
    });
    world.advance(PIPE_HOLD_MS);
    expect(await next, String(isHanded)).toEqual({ ok: true, value: undefined });
    expect(await offered, String(isHanded)).toEqual({
      kind: "notTaken",
      wait: "launcher-busy",
      reason: expect.stringContaining("replaced"),
    });
  }
});

test("a line handed over before a replacement that never ends is let go as one that may have gone in", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  await lineOf(asking);
  world.inputs.beganReplacing(seat, TOKEN, { replacement: 1, keepsConversation: true });
  let outcome: unknown;
  const settling = offered.then((settled) => {
    outcome = settled;
  });
  for (let waited = 0; waited < PIPE_REPLACE_WINDOW_MS; waited += PIPE_WRITE_WINDOW_MS) {
    await Promise.resolve();
    expect(outcome).toBeUndefined();
    world.advance(PIPE_WRITE_WINDOW_MS);
  }
  world.advance(PIPE_WRITE_WINDOW_MS);
  await settling;
  expect(outcome).toEqual({ kind: "takenUnconfirmed" });
});

test("a word that a line already settled went unwritten is never handed the next line", async () => {
  const world = lanes();
  const asking = ask(world);
  const first = world.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(asking);
  world.advance(PIPE_WRITE_WINDOW_MS);
  expect(await first).toEqual({ kind: "takenUnconfirmed" });
  const waiting = ask(world);
  const next = world.inputs.offer(seat, LINE, SENT);
  const delivered = await lineOf(waiting);
  expect(delivered.id).not.toBe(handed.id);
  expect(await world.inputs.take(seat, { token: TOKEN, written: undefined, unwritten: handed.id })).toEqual({
    ok: true,
    value: undefined,
  });
  const again = await lineOf(ask(world));
  expect(again).toEqual(delivered);
  expect(await acknowledge(world, again.id)).toEqual({ ok: true, value: undefined });
  expect(await next).toEqual({ kind: "written" });
});

test("an ended process's asks and target are let go, and a late end of the one before it takes nothing", async () => {
  const world = lanes();
  const asking = world.inputs.take(seat, { token: TOKEN, written: undefined, childId: "first" });
  expect(world.inputs.isStarting(seat)).toBe(false);
  expect(world.inputs.target(seat)).toMatchObject({ childId: "first" });

  world.inputs.onSeatEnded(seat, TOKEN);
  expect(await asking).toEqual({ ok: true, value: undefined });
  expect(world.inputs.isStarting(seat)).toBe(true);
  expect(world.inputs.isLauncherPresent(seat)).toBe(false);
  expect(world.inputs.target(seat)).toBeUndefined();

  world.replace(NEXT_TOKEN);
  const next = world.inputs.take(seat, { token: NEXT_TOKEN, written: undefined, childId: "second" });
  world.inputs.onSeatEnded(seat, TOKEN);
  expect(world.inputs.isLauncherPresent(seat)).toBe(true);
  expect(world.inputs.target(seat)).toMatchObject({ childId: "second" });
  world.inputs.onSeatEnded(seat, NEXT_TOKEN);
  expect(await next).toEqual({ ok: true, value: undefined });
});
