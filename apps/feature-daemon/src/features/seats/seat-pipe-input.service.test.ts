import { expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  createPipeInputs,
  PIPE_GONE_AFTER_MS,
  PIPE_HOLD_MS,
  PIPE_TAKE_WINDOW_MS,
  PIPE_WRITE_WINDOW_MS,
} from "./seat-pipe-input.service.ts";
import type { SentLineOptions } from "./seat-pipe-input.types.ts";

/** A seat token's length, 32 bytes in hex. */
const TOKEN_DIGITS = 64;
const TOKEN = "a".repeat(TOKEN_DIGITS);
const NEXT_TOKEN = "b".repeat(TOKEN_DIGITS);
const LINE = '{"type":"user","message":{"role":"user","content":"his own words"}}';
const LATER_START_MS = 86_400_000;
/** The session the seat's process runs, the one before it, and the one that takes its name after it. */
const SESSION = episodeIdOf("seat_100");
const EARLIER_SESSION = episodeIdOf("seat_99");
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

function lanes(startMs = 0): Lanes {
  const clock = createManualClock(startMs);
  let running = { token: TOKEN, session: SESSION };
  const inputs = createPipeInputs({ clock, runningOf: () => running });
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

/** Reports any unexpected rejection from an intentionally unawaited test call. */
function background(pending: Promise<unknown>): void {
  void pending.catch((error: unknown) => {
    reportError(error);
  });
}

/** The line an ask was answered with; the test fails when it was answered with none. */
async function lineOf(asked: ReturnType<Lanes["inputs"]["take"]>): Promise<{ id: string; line: string }> {
  const taken = await asked;
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the ask was answered with no line");
  }
  return taken.value;
}

test("a line goes to the launcher that waits for one, and is written once the launcher says so on its next ask", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  const taken = await lineOf(asking);
  expect(taken.line).toBe(LINE);
  background(ask(world, TOKEN, taken.id));
  expect(await offered).toEqual({ kind: "written" });
});

test("a launcher that has never asked carries no input, so its line fails at once and a resend is safe", async () => {
  const world = lanes();
  expect(await world.inputs.offer(seat, LINE, SENT)).toMatchObject({
    kind: "notTaken",
    failureKind: "launcher-not-asking",
  });
});

test("a line no ask takes in the take window reached nothing, so it is not taken", async () => {
  const world = lanes();
  const asking = ask(world);
  world.advance(PIPE_HOLD_MS);
  await asking;
  const offered = world.inputs.offer(seat, LINE, SENT);
  world.advance(PIPE_TAKE_WINDOW_MS);
  expect(await offered).toMatchObject({
    kind: "notTaken",
    failureKind: "launcher-not-asking",
  });
});

test("a line sent to the seat's earlier session is not this session's, and never reaches it", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, { session: EARLIER_SESSION });
  world.advance(PIPE_HOLD_MS);
  // The launcher's ask settles first: handed the line, it fails here at once rather than waiting out a write.
  expect(await asking).toEqual({ ok: true, value: undefined });
  expect(await offered).toMatchObject({ kind: "notTaken" });
  expect(await offered).not.toHaveProperty("failureKind");
});

test("a line handed to an ask that never reached the launcher is handed again to its next ask, and written once", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  const lost = await lineOf(asking);
  const again = await lineOf(ask(world));
  expect(again).toEqual(lost);
  background(ask(world, TOKEN, again.id));
  expect(await offered).toEqual({ kind: "written" });
});

test("a line handed and never said written may have been read, so it is neither written nor untaken", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  await lineOf(asking);
  world.advance(PIPE_WRITE_WINDOW_MS);
  expect(await offered).toEqual({ kind: "takenUnconfirmed" });
});

test("a new session that takes the seat's name never gets the line of the session before it", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  await lineOf(asking);
  world.replace(NEXT_TOKEN);
  const next = ask(world, NEXT_TOKEN);
  expect(await offered).toEqual({ kind: "takenUnconfirmed" });
  world.advance(PIPE_HOLD_MS);
  expect(await next).toEqual({ ok: true, value: undefined });
});

test("a word that a line of an earlier daemon was written never settles a line of this one", async () => {
  const before = lanes();
  const asking = ask(before);
  background(before.inputs.offer(seat, LINE, SENT));
  const old = await lineOf(asking);
  const after = lanes(LATER_START_MS);
  const first = ask(after);
  const offered = after.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(first);
  expect(handed.id).not.toBe(old.id);
  const stillOffered = await lineOf(ask(after, TOKEN, old.id));
  expect(stillOffered).toEqual(handed);
  background(ask(after, TOKEN, handed.id));
  expect(await offered).toEqual({ kind: "written" });
});

test("a line for a seat whose launcher stopped asking fails at once, without waiting out the take window", async () => {
  const world = lanes();
  const asking = ask(world);
  world.advance(PIPE_HOLD_MS);
  expect(await asking).toEqual({ ok: true, value: undefined });
  world.advance(PIPE_GONE_AFTER_MS + 1);
  expect(await world.inputs.offer(seat, LINE, SENT)).toMatchObject({
    kind: "notTaken",
    failureKind: "launcher-not-asking",
  });
});

test("an ask with no line is answered with none once the hold passes, and an ask by another token is refused", async () => {
  const world = lanes();
  const asking = ask(world);
  world.advance(PIPE_HOLD_MS);
  expect(await asking).toEqual({ ok: true, value: undefined });
  expect(await ask(world, NEXT_TOKEN)).toMatchObject({ ok: false });
});

test("an ask whose connection closed is never handed a line, which waits for the launcher's next ask", async () => {
  const world = lanes();
  const lost = new AbortController();
  const asking = world.inputs.take(seat, { token: TOKEN, written: undefined, connectionLost: lost.signal });
  lost.abort();
  expect(await asking).toEqual({ ok: true, value: undefined });
  const offered = world.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(ask(world));
  background(ask(world, TOKEN, handed.id));
  expect(await offered).toEqual({ kind: "written" });
});

test("a line its launcher could not write, its program's input closed first, fails with nothing written", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(asking);
  expect(await world.inputs.take(seat, { token: TOKEN, written: undefined, unwritten: handed.id })).toEqual({
    ok: true,
    value: undefined,
  });
  expect(await offered).toMatchObject({ kind: "notTaken" });
  expect(await offered).not.toHaveProperty("failureKind");
});

test("a line its launcher hands back, saying why it cannot go now, fails with that reason and the next is handed on", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(asking);
  const why = "a clear typed in the session runs first";
  expect(
    await world.inputs.take(seat, {
      token: TOKEN,
      written: undefined,
      unwritten: handed.id,
      unwrittenReason: why,
    }),
  ).toEqual({ ok: true, value: undefined });
  expect(await offered).toEqual({ kind: "notTaken", reason: why, isHandedBack: true });
  const askingAgain = ask(world);
  const next = world.inputs.offer(seat, LINE, SENT);
  const again = await lineOf(askingAgain);
  background(ask(world, TOKEN, again.id));
  expect(await next).toEqual({ kind: "written" });
});

test("a line sent while the seat ran no session is no session's, and never reaches the one that runs now", async () => {
  const world = lanes();
  const asking = ask(world);
  const offered = world.inputs.offer(seat, LINE, { session: undefined });
  world.advance(PIPE_HOLD_MS);
  expect(await asking).toEqual({ ok: true, value: undefined });
  expect(await offered).toMatchObject({ kind: "notTaken" });
});

test("the session a line is sent to is the one the seat's process runs, and a new process's is another", () => {
  const world = lanes();
  expect(world.inputs.sessionOf(seat)).toBe(SESSION);
  world.replace(NEXT_TOKEN);
  expect(world.inputs.sessionOf(seat)).toBe(NEXT_SESSION);
});

test("a word that a line already settled went unwritten is never handed the next line", async () => {
  const world = lanes();
  const asking = ask(world);
  const first = world.inputs.offer(seat, LINE, SENT);
  const handed = await lineOf(asking);
  world.advance(PIPE_WRITE_WINDOW_MS);
  expect(await first).toEqual({ kind: "takenUnconfirmed" });
  background(ask(world));
  const next = world.inputs.offer(seat, LINE, SENT);
  expect(await world.inputs.take(seat, { token: TOKEN, written: undefined, unwritten: handed.id })).toEqual({
    ok: true,
    value: undefined,
  });
  const again = await lineOf(ask(world));
  background(ask(world, TOKEN, again.id));
  expect(await next).toEqual({ kind: "written" });
});
