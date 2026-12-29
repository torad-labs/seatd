import { expect } from "bun:test";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import type { DeclarationRead, StoredDeclaration } from "#features/declarations/declaration.types.ts";
import type { DeclarationsFailure } from "#features/declarations/declarations.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { settle } from "#kernel/_settle.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { typedInto as typedIntoProcess } from "./_connection-world.ts";
import {
  createMemoryFeatures,
  type MemoryFeatures,
  type MemoryFeaturesOptions,
} from "./feature-ports.memory.ts";

// The declarations service over the real seat service, wired as the daemon root wires it: a start is
// a host spawn through the seat service, a stop a kill. What a verb did is read where it lands, at
// the edges: the processes the PTY started and what was typed into them, the scopes systemd was
// asked to stop, the rows on disk, and the clock.

/** The pid the PTY gives its first process, as the world's launcher numbers them. */
const FIRST_PID = 4000;
/** How many turns of pending promise work a flush lets pass. */
const MICROTASK_TURNS = 50;

export type WorldProcess = MemoryFeatures["launcher"]["processes"][number];

/** What a process was launched as, in plain strings. */
export interface LaunchedAs {
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export const WAKE_TEXT = "seat lifecycle wake — reply ok\r";
/**
 * The flags a Claude seat's declared effort travels by, at the effort a declaration takes when none is given
 * (`declarations-declare.service.ts`); they go in front of every argv a declared Claude seat is started with.
 */
export const CHOICE: readonly string[] = ["--effort", "high"];

/** What the SQLite adapter reports for a hand-edited extra_args cell. */
export const DAMAGED_REASON = "extra_args is not valid JSON";
export const LOOPBACK_ENDPOINT = "http://127.0.0.1:8080/v1";
/** What each provider is started as on the world's machine. */
export const CLAUDE = "/usr/bin/claude";
export const CODEX = "/usr/bin/codex";
/** Where the world's clock stands when a test starts it at a time of its own. */
export const CLOCK_START_MS = 1000;
export const HALF_SECOND_MS = 500;
/** How long the seat service waits after a failed scope stop before it tries again, as the world sets it. */
export const STOP_RETRY_MS = 2000;
/** How long a verb waits for an exited seat's scope to settle before it gives up. */
export const SETTLE_DEADLINE_MS = 10_000;
/** More scope stops than the seat service ever tries, so every one of them fails. */
export const EVERY_STOP = 1000;
/** The session a fresh claude start pins its seat to: a new UUID for each start. */
export const NEW_PIN = expect.stringMatching(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
);

/** A world wired as the daemon root wires it, with its clock starting at `startMs`. */
export function worldAt(startMs: number, options?: Omit<MemoryFeaturesOptions, "clock">): MemoryFeatures {
  return createMemoryFeatures({ ...options, clock: createManualClock(startMs) });
}

/** Every process the PTY started for the seat, oldest first. */
export function launchesOf(world: MemoryFeatures, seatRaw: string): readonly WorldProcess[] {
  return world.launcher.processes.filter((started) => started.spec.env.TORAD_SEAT === seatRaw);
}

/** The argv of each process the PTY started for the seat, oldest first. */
export function argsOf(world: MemoryFeatures, seatRaw: string): string[][] {
  return launchesOf(world, seatRaw).map((started) => [...started.spec.args]);
}

/** The newest process the PTY started for the seat. */
export function newestOf(world: MemoryFeatures, seatRaw: string): WorldProcess {
  return world.processOf(seatNamed(seatRaw));
}

export function launchedAs(started: WorldProcess): LaunchedAs {
  const { executable, cwd, args, env } = started.spec;
  return { executable, cwd, args, env };
}

/** The last argument the seat's newest process was started with, where a fresh claude start puts its pin. */
export function lastArgOf(world: MemoryFeatures, seatRaw: string): string {
  const last = newestOf(world, seatRaw).spec.args.at(-1);
  if (last === undefined) {
    throw new Error(`${seatRaw} was started with no arguments`);
  }
  return last;
}

/** The pid the PTY gives the next process it starts. */
export function nextPid(world: MemoryFeatures): number {
  return FIRST_PID + world.launcher.processes.length;
}

/** What callers typed into the seat's newest process, without the screen's replies. */
export function typedInto(world: MemoryFeatures, seatRaw: string): string {
  return typedIntoProcess(newestOf(world, seatRaw));
}

export function isAlive(world: MemoryFeatures, seatRaw: string): boolean {
  return world.seats.isAlive(seatNamed(seatRaw));
}

/** The stored declaration of a row that must read back whole. */
export function storedBy(world: MemoryFeatures, seatRaw: string): StoredDeclaration | undefined {
  const read = world.declarationRows.get(seatNamed(seatRaw));
  if (read !== undefined && !read.ok) {
    throw new Error(`row for ${seatRaw} is corrupt`);
  }
  return read?.value;
}

export function seatOf(read: DeclarationRead): SeatName {
  if (read.ok) {
    return read.value.seat;
  }
  return read.error.seat;
}

/** Lets every queued microtask run, with the clock standing still. */
export function flushMicrotasks(): Promise<void> {
  return settle(MICROTASK_TURNS);
}

/** The verb's answer, given with the clock standing still: the test fails when the verb waited on a timer. */
export async function answeredAtOnce<T>(pending: Promise<T>): Promise<T> {
  let isAnswered = false;
  const markAnswered = (): void => {
    isAnswered = true;
  };
  void pending.then(markAnswered, markAnswered);
  await flushMicrotasks();
  if (!isAnswered) {
    throw new Error("the verb waited on the clock instead of answering");
  }
  return pending;
}

/**
 * A claude row put on disk past declare, with `changes` over it: as a hand edit, or a daemon with older rules,
 * left it.
 */
export function storeRow(
  world: MemoryFeatures,
  changes: { readonly seat: string } & Partial<Omit<StoredDeclaration, "seat">>,
): void {
  world.declarationRows.put({
    provider: "claude",
    workDir: "/x",
    model: undefined,
    effort: "high",
    extraArgs: [],
    harnessSessionId: undefined,
    endpoint: undefined,
    declaredAt: 0,
    updatedAt: 0,
    ...changes,
    seat: seatNamed(changes.seat),
  });
}

/** A seat running with no say from its declaration, as a spawn on its own leaves it. */
export async function runningAdHoc(world: MemoryFeatures, seatRaw: string): Promise<WorldProcess> {
  return (await world.spawnSeat(seatRaw)).process;
}

/** The seat's newest process ends on its own, and the seat service sees it end. */
export async function exitsOnItsOwn(world: MemoryFeatures, seatRaw: string): Promise<void> {
  newestOf(world, seatRaw).exit({ code: 0, signal: undefined });
  await flushMicrotasks();
}

/** Whether the process was killed: sent SIGKILL, and ended. */
export function wasKilled(started: WorldProcess): boolean {
  return started.signals.includes("SIGKILL") && started.hasExited;
}

/** A refusal as `kind: what it says`, whichever of reason and detail its kind carries. */
export function reasonOf<T>(result: Result<T, DeclarationsFailure>): string | undefined {
  if (result.ok) {
    return undefined;
  }
  const failure = result.error;
  if ("reason" in failure) {
    return `${failure.kind}: ${failure.reason}`;
  }
  if ("detail" in failure) {
    return `${failure.kind}: ${failure.detail}`;
  }
  return failure.kind;
}

/** What a verb answered, as its failure's kind, or "ok" when it did not fail. */
export function kindOf(result: Result<unknown, DeclarationsFailure>): "ok" | DeclarationsFailure["kind"] {
  if (result.ok) {
    return "ok";
  }
  return result.error.kind;
}
