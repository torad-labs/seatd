import { createManualClock } from "@seatd/host/manual-clock.memory";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createPipeInputs, PIPE_HOLD_MS } from "./seat-pipe-input.service.ts";
import type { SentLineOptions } from "./seat-pipe-input.types.ts";

/*
 * One pipe seat's inputs over a manual clock, with its launcher's asks made by the test: the process that runs, the
 * session it runs, and the one that takes the seat's name after it.
 */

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

export { acknowledge, ask, LINE, lanes, lineOf, NEXT_SESSION, NEXT_TOKEN, SENT, SESSION, seat, TOKEN };
