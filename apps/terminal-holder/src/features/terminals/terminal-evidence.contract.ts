import { describe, expect, test } from "bun:test";
import { TERMINAL_WAIT_CAPABILITY } from "@seatd/holder-protocol/holder-protocol";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { TerminalEvidence, TerminalWatch } from "./terminal-evidence.port.ts";
import type { TerminalWaitObservation } from "./terminal-wait.port.ts";

/*
 * What every TerminalEvidence promises (.dev/plans/macos-support, milestone 06), stated once and run against each
 * implementation: the memory one everywhere, Linux's on Linux. A world launches programs on terminals of
 * their own through the evidence's bracket, as the holder's launcher does, without the suite knowing how. Every
 * observation a test asks is timed, and each test holds all of them to the budget, whatever its program does.
 */

/** An observation's budget, and what a loaded host's timers may add to it. */
const BUDGET_MS = 100;
const TIMER_SLACK_MS = 100;
const SLOWEST_ALLOWED_MS: number = BUDGET_MS + TIMER_SLACK_MS;
/** How long a shell may take to reach its prompt, and how often it is asked meanwhile. */
const READY_MS = 5000;
const POLL_MS = 20;
/** How many times a program that never waits is asked, a poll apart. */
const NEVER_ASKS = 10;
/** Room for a real shell to start, reach its prompt and be ended, on a loaded host. */
const TEST_MS = 20_000;

/** One test's world, the programs it started, and how long its slowest observation took. */
interface Run {
  readonly world: EvidenceWorld;
  launch(kind: ProgramKind): Promise<WorldTerminal>;
  /** One observation, timed. */
  observe(terminal: WorldTerminal, startIdentity: string): Promise<TerminalWaitObservation>;
  slowestMs(): number;
}

/** Runs one test in a world of its own and ends every program it started, however the test ends. */
async function inWorld(makeWorld: () => EvidenceWorld, body: (run: Run) => Promise<void>): Promise<void> {
  const world = makeWorld();
  const started: WorldTerminal[] = [];
  let slowest = 0;
  try {
    await body({
      world,
      launch: async (kind: ProgramKind): Promise<WorldTerminal> => {
        const terminal = await world.launch(kind);
        started.push(terminal);
        return terminal;
      },
      observe: async (terminal: WorldTerminal, startIdentity: string): Promise<TerminalWaitObservation> => {
        const began = world.nowMs();
        const answer = await terminal.watch.observe(startIdentity);
        slowest = Math.max(slowest, world.nowMs() - began);
        return answer;
      },
      slowestMs: (): number => slowest,
    });
  } finally {
    await Promise.all(started.map((terminal) => terminal.end()));
  }
}

function startOf(world: EvidenceWorld, pid: number): string {
  const read = world.facts.fact(pid);
  if (read.kind !== "known") {
    throw new Error(`process ${pid} has no start to read: ${JSON.stringify(read)}`);
  }
  return read.value.start;
}

/** The first observation that proves a wait, once the shell reaches its prompt, or the last one asked. */
async function proven(run: Run, terminal: WorldTerminal): Promise<TerminalWaitObservation> {
  const start = startOf(run.world, terminal.pid);
  const deadline = run.world.nowMs() + READY_MS;
  let latest = await run.observe(terminal, start);
  while (!latest.hasTerminalInputWait && run.world.nowMs() < deadline) {
    await run.world.pass(POLL_MS);
    latest = await run.observe(terminal, start);
  }
  return latest;
}

/** The observations, of a number asked a poll apart, that saw the program waiting. */
async function seenWaiting(run: Run, terminal: WorldTerminal): Promise<TerminalWaitObservation[]> {
  const start = startOf(run.world, terminal.pid);
  const seen: TerminalWaitObservation[] = [];
  for (let asked = 0; asked < NEVER_ASKS; asked += 1) {
    const answer = await run.observe(terminal, start);
    if (answer.hasTerminalInputWait) {
      seen.push(answer);
    }
    await run.world.pass(POLL_MS);
  }
  return seen;
}

function proofTests(makeWorld: () => EvidenceWorld): void {
  test(
    "it offers the input-wait capability, and proves a shell at its prompt waits, with the leader's CPU time",
    () =>
      inWorld(makeWorld, async (run: Run) => {
        expect(run.world.evidence.capabilities).toContain(TERMINAL_WAIT_CAPABILITY);
        const shell = await run.launch("at-prompt");
        const answer = await proven(run, shell);
        expect(answer).toMatchObject({ hasTerminalInputWait: true });
        const fact = run.world.facts.fact(shell.pid);
        expect(fact).toMatchObject({ kind: "known", value: { cpuTicks: answer.cpuTicks } });
        expect(run.slowestMs()).toBeLessThanOrEqual(SLOWEST_ALLOWED_MS);
      }),
    TEST_MS,
  );

  test(
    "a program that computes, or sleeps without reading, is never seen waiting",
    () =>
      inWorld(makeWorld, async (run: Run) => {
        expect(await seenWaiting(run, await run.launch("computing"))).toEqual([]);
        expect(await seenWaiting(run, await run.launch("sleeping"))).toEqual([]);
        expect(run.slowestMs()).toBeLessThanOrEqual(SLOWEST_ALLOWED_MS);
      }),
    TEST_MS,
  );

  test(
    "a program that reads another terminal is never seen waiting on its own",
    () =>
      inWorld(makeWorld, async (run: Run) => {
        expect(await seenWaiting(run, await run.launch("reading-another-terminal"))).toEqual([]);
        expect(run.slowestMs()).toBeLessThanOrEqual(SLOWEST_ALLOWED_MS);
      }),
    TEST_MS,
  );
}

function refusalTests(makeWorld: () => EvidenceWorld): void {
  test(
    "an observation in flight when the terminal is invalidated answers not waiting, and says why",
    () =>
      inWorld(makeWorld, async (run: Run) => {
        const shell = await run.launch("at-prompt");
        expect(await proven(run, shell)).toMatchObject({ hasTerminalInputWait: true });
        const answer = run.observe(shell, startOf(run.world, shell.pid));
        shell.watch.invalidate();
        const settled = await answer;
        expect(settled.hasTerminalInputWait).toBe(false);
        expect(settled.reason).not.toBe("");
        expect(run.slowestMs()).toBeLessThanOrEqual(SLOWEST_ALLOWED_MS);
      }),
    TEST_MS,
  );

  test(
    "an observation asked with another start than the leader's answers not waiting",
    () =>
      inWorld(makeWorld, async (run: Run) => {
        const shell = await run.launch("at-prompt");
        expect(await proven(run, shell)).toMatchObject({ hasTerminalInputWait: true });
        const stale = `${startOf(run.world, shell.pid)}0`;
        expect(await run.observe(shell, stale)).toMatchObject({ hasTerminalInputWait: false });
        expect(run.slowestMs()).toBeLessThanOrEqual(SLOWEST_ALLOWED_MS);
      }),
    TEST_MS,
  );
}

/** What a world's program does on its terminal once it is started. */
export type ProgramKind = "at-prompt" | "computing" | "sleeping" | "reading-another-terminal";

/** A program the world started on a terminal of its own, until the world ends it. */
export interface WorldTerminal {
  readonly pid: number;
  /** What the evidence's bracket answered for its launch. */
  readonly watch: TerminalWatch;
  /** Ends it, and anything the world started beside it, and waits until they are gone. */
  end(): Promise<void>;
}

export interface EvidenceWorld {
  readonly evidence: TerminalEvidence;
  /** The host's process facts, where the suite reads the start and CPU time an observation is compared with. */
  readonly facts: ProcessFacts;
  /** Starts a program of this kind through the evidence's bracket, and answers once it is doing it. */
  launch(kind: ProgramKind): Promise<WorldTerminal>;
  /** Lets this much of the world's time pass: real time in a real world. */
  pass(ms: number): Promise<void>;
  /** The world's time in ms, which never goes back: what an observation's time is measured on. */
  nowMs(): number;
}

/** Registers the contract's tests for one implementation; each test makes a fresh world with `makeWorld`. */
export function terminalEvidenceContract(name: string, makeWorld: () => EvidenceWorld): void {
  describe(`TerminalEvidence: ${name}`, () => {
    proofTests(makeWorld);
    refusalTests(makeWorld);
  });
}
