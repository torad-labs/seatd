import type { MemoryProcess } from "#features/seats/seat-launcher.memory.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type SeatWorld, seatNamed, spawnRequest, until } from "./_seat-world.ts";

/*
 * What `seats-kill-episode-sequence.test.ts` drives: a seeded sequence of starts, natural exits and Stops by episode
 * over synthetic processes, and a model of which invocation is live. The model says what each Stop must answer and
 * what it may send; the run notes each place the seats feature differs, and the test says there are none. The host is
 * in memory and every process is a recorder, so nothing real is started, signalled or stopped.
 */

const STEPS = 18;
const NAMES = ["alpha", "beta", "gamma"];
/** Lehmer's generator (MINSTD): the same seed gives the same sequence on every machine, with no bit operations. */
const LEHMER_MULTIPLIER = 48_271;
const LEHMER_MODULUS = 2_147_483_647;
/** An episode no world here has opened by any step: a synthetic wrong recipient. */
const NEVER_ISSUED = 900_000_000;

/** How a backend can bind a Stop to an invocation. */
interface Backend {
  readonly name: string;
  /** Whether it can bind a Stop to one invocation, so that the Stop of a live episode is delivered. */
  readonly isBinding: boolean;
  /** Whether its seats run in a scope, which a Stop is then delivered through, or in none, so by the handle. */
  readonly isScoped: boolean;
  /** The world its seats run in. */
  world(): SeatWorld;
  /** Called with each started process, before any Stop. */
  prepare(process: MemoryProcess): void;
}

/** One invocation the sequence started. */
interface Invocation {
  readonly seat: SeatName;
  readonly episode: EpisodeId;
  readonly process: MemoryProcess;
  /** The scope the world started it in, if it started it in one. */
  readonly scope: string | undefined;
  /** True from its start until it ended, by a delivered Stop or by itself. */
  isLive: boolean;
}

/** Which cases a run reached, so a generator that reached none fails instead of passing with nothing tested. */
interface Reached {
  stoppedLive: number;
  staleWhileReplaced: number;
  neverIssued: number;
}

/** What a run found: each place the seats feature differs from the model, and the cases it reached. */
interface Outcome {
  readonly violations: string[];
  readonly verdicts: boolean[];
  readonly reached: Reached;
}

type Kind = "start" | "exits" | "stopLive" | "stopStale" | "never";

interface Sequence {
  readonly backend: Backend;
  readonly world: SeatWorld;
  readonly history: Invocation[];
  readonly outcome: Outcome;
  random(): number;
}

function generator(seed: number): () => number {
  let state = seed;
  return (): number => {
    state = (state * LEHMER_MULTIPLIER) % LEHMER_MODULUS;
    return state / LEHMER_MODULUS;
  };
}

function pick<T>(random: () => number, options: readonly T[]): T {
  const chosen = options[Math.floor(random() * options.length)];
  if (chosen === undefined) {
    throw new Error("nothing to pick from");
  }
  return chosen;
}

function episodeNamed(id: number): EpisodeId {
  const parsed = parseSeatId(`seat_${id}`);
  if (parsed === undefined) {
    throw new Error(`no episode ${id}`);
  }
  return parsed;
}

/** What the world's recorders hold: the scopes asked to stop, and each process's signals, in the order started. */
function recordedIn(sequence: Sequence): { readonly stops: string; readonly signals: readonly string[] } {
  return {
    stops: JSON.stringify(sequence.world.scopes.stops),
    signals: sequence.history.map((invocation) => JSON.stringify(invocation.process.signals)),
  };
}

function note(sequence: Sequence, difference: string): void {
  sequence.outcome.violations.push(difference);
}

function liveOf(history: readonly Invocation[], seat: SeatName): Invocation | undefined {
  return history.find((invocation) => invocation.seat === seat && invocation.isLive);
}

function liveInvocations(history: readonly Invocation[]): Invocation[] {
  return history.filter((invocation) => invocation.isLive);
}

async function start(sequence: Sequence): Promise<void> {
  const { world, history, backend } = sequence;
  const empty = NAMES.filter((name) => liveOf(history, seatNamed(name)) === undefined);
  const seat = seatNamed(pick(sequence.random, empty));
  const scopesBefore = [...world.scopes.running];
  const spawned = await world.spawned(spawnRequest(seat));
  if (spawned.episode === undefined) {
    throw new Error("the spawn opened no episode");
  }
  const process = world.processOf(spawned);
  backend.prepare(process);
  const scope = world.scopes.running.find((running) => !scopesBefore.includes(running));
  if ((scope !== undefined) !== backend.isScoped) {
    note(sequence, `${seat} did not run as ${backend.name} does, scope ${String(scope)}`);
  }
  history.push({ seat, episode: spawned.episode, process, scope, isLive: true });
}

/** Every invocation the model says is live runs, and no signal reached one but by a Stop that named it. */
function expectLiveRunning(sequence: Sequence, when: string): void {
  for (const invocation of liveInvocations(sequence.history)) {
    if (invocation.process.hasExited || !sequence.world.seats.isAlive(invocation.seat)) {
      note(sequence, `${when}: ${invocation.seat} (episode ${invocation.episode}) no longer runs`);
    }
  }
}

/** What a delivered Stop sent, as the model says: the invocation's own scope or its own handle, and nothing else. */
function sentOnlyTo(sequence: Sequence, target: Invocation, before: ReturnType<typeof recordedIn>): void {
  const after = recordedIn(sequence);
  const index = sequence.history.indexOf(target);
  const gained = [...JSON.parse(before.signals[index] ?? "[]"), "SIGKILL"];
  if (target.scope === undefined) {
    if (after.stops !== before.stops || after.signals[index] !== JSON.stringify(gained)) {
      note(sequence, `Stop of ${target.episode} was not sent through its own handle alone`);
    }
  } else if (after.stops !== JSON.stringify([...JSON.parse(before.stops), target.scope])) {
    note(sequence, `Stop of ${target.episode} did not stop its own scope alone`);
  }
  const others = (all: readonly string[]): readonly string[] => all.filter((_, other) => other !== index);
  if (JSON.stringify(others(after.signals)) !== JSON.stringify(others(before.signals))) {
    note(sequence, `Stop of ${target.episode} sent a signal to another invocation`);
  }
}

async function stop(sequence: Sequence, episode: EpisodeId): Promise<void> {
  const { backend, world, history } = sequence;
  const target = history.find((invocation) => invocation.episode === episode);
  const mustDeliver = backend.isBinding && target?.isLive === true;
  const before = recordedIn(sequence);
  const { isStopped: answer } = await world.seats.killEpisode(episode);
  sequence.outcome.verdicts.push(answer);
  if (answer !== mustDeliver) {
    note(sequence, `Stop of ${episode} answered ${answer}, not ${mustDeliver}`);
  }
  if (target === undefined || !mustDeliver) {
    // A Stop that is refused, or names no live invocation, sends nothing to anything.
    const after = recordedIn(sequence);
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      note(sequence, `Stop of ${episode} sent something though it ends nothing`);
    }
    expectLiveRunning(sequence, `after Stop of ${episode}`);
    return;
  }
  sentOnlyTo(sequence, target, before);
  // The invocation ends as its backend's kill would end it, and only then is its seat gone.
  if (!target.process.hasExited) {
    target.process.exit({ code: undefined, signal: "SIGKILL" });
  }
  await until(() => !world.seats.isAlive(target.seat));
  target.isLive = false;
  expectLiveRunning(sequence, `after Stop of ${episode}`);
}

function kindsOf(history: readonly Invocation[]): Kind[] {
  const kinds: Kind[] = ["never"];
  if (NAMES.some((name) => liveOf(history, seatNamed(name)) === undefined)) {
    kinds.push("start", "start");
  }
  if (liveInvocations(history).length > 0) {
    kinds.push("stopLive", "stopLive", "exits");
  }
  if (history.some((invocation) => !invocation.isLive)) {
    kinds.push("stopStale");
  }
  return kinds;
}

async function stepOf(sequence: Sequence, kind: Kind, step: number): Promise<void> {
  const { history, outcome, random } = sequence;
  switch (kind) {
    case "start":
      await start(sequence);
      return;
    case "exits": {
      // The program ends by itself, as a command that finishes does: its name is free for a replacement.
      const ending = pick(random, liveInvocations(history));
      ending.process.exit({ code: 0, signal: undefined });
      await until(() => !sequence.world.seats.isAlive(ending.seat));
      ending.isLive = false;
      expectLiveRunning(sequence, `after ${ending.seat} ended`);
      return;
    }
    case "stopLive":
      outcome.reached.stoppedLive += 1;
      await stop(sequence, pick(random, liveInvocations(history)).episode);
      return;
    case "stopStale": {
      const old = pick(
        random,
        history.filter((invocation) => !invocation.isLive),
      );
      if (liveOf(history, old.seat) !== undefined) {
        outcome.reached.staleWhileReplaced += 1;
      }
      await stop(sequence, old.episode);
      return;
    }
    case "never":
      outcome.reached.neverIssued += 1;
      await stop(sequence, episodeNamed(NEVER_ISSUED + step));
      return;
    default:
      throw new Error(`no step of kind ${String(kind satisfies never)}`);
  }
}

/** One generated sequence over `backend`'s world, and what differed from the model along it. */
async function runSequence(backend: Backend, seed: number): Promise<Outcome> {
  const outcome: Outcome = {
    violations: [],
    verdicts: [],
    reached: { stoppedLive: 0, staleWhileReplaced: 0, neverIssued: 0 },
  };
  const sequence: Sequence = {
    backend,
    world: backend.world(),
    history: [],
    outcome,
    random: generator(seed),
  };
  for (let step = 0; step < STEPS; step += 1) {
    await stepOf(sequence, pick(sequence.random, kindsOf(sequence.history)), step);
  }
  const { history } = sequence;
  // Each start was its own invocation, even where it reused a name an ended one had.
  if (new Set(history.map((invocation) => invocation.episode)).size !== history.length) {
    note(sequence, "two starts were given one episode");
  }
  expectLiveRunning(sequence, "at the end");
  if (liveInvocations(history).some((invocation) => invocation.process.signals.length > 0)) {
    note(sequence, "a signal reached an invocation no Stop of it was delivered to");
  }
  return outcome;
}

export type { Backend, Reached };
export { runSequence };
