import { describe, expect, test } from "bun:test";
import type { Read } from "./process-facts.port.ts";
import type { ExactProcess, ProcessSignals } from "./process-signals.port.ts";
import { parseProcessStart } from "./process-start.ts";

/*
 * What every ProcessSignals answers for the same situation, stated once and run against the running kernel
 * (posix/process-signals.adapter.integration.test.ts) and the memory host (process-signals.memory.test.ts): a life is
 * alive only while that very life runs; a zombie of it, which the system still has and the table shows exited, is
 * gone, as that life has ended, though by its pid alone it is never gone; a process this user may not signal is refused after it is found; and a group is reached
 * through any live member, whatever became of the process that led it and whoever that member runs as, and is gone only
 * when none is left.
 */

/** How long a process that was sent an ending signal is given to end, and one sent nothing is watched for an end. */
const ENDS_WITHIN_MS = 5000;
const UNTOUCHED_MS = 100;
/** A pid no kernel gives a process: one past what `pid_t` holds. */
const PAST_LARGEST_PID = 2_147_483_648;

/** A process the world started, and whether it ends within a time. */
interface SignalChild {
  readonly pid: number;
  hasEnded(withinMs: number): Promise<boolean>;
}

/** A group the world started, whose leader has exited, and its one live member. */
interface LeftGroup {
  readonly pgid: number;
  readonly member: SignalChild;
}

/** Real situations for the suite to ask about, made without the suite knowing how. */
interface SignalWorld {
  readonly signals: ProcessSignals;
  /** A process that runs until it is signalled, leading a group of its own. */
  running(): Promise<SignalChild>;
  /** The pid of a process that ended and was reaped. */
  reaped(): Promise<number>;
  /** A process's life read while it ran, after it has exited and while it is left unreaped. */
  zombie(): Promise<ExactProcess>;
  /** A group whose leader exited and is left unreaped, with one member still running. */
  zombieLed(): Promise<LeftGroup>;
  /** A group whose leader exited and was reaped, with one member still running. */
  reapedLed(): Promise<LeftGroup>;
  /** Whether this user may run a command as another user here without a password, as `sudo -n` does. */
  readonly canRunAsAnother: boolean;
  /**
   * A group whose leader exited and was reaped, its one live member a command this user ran as another user: sudo,
   * which runs as root and which this user may still signal, as it started it.
   */
  runAsAnotherLed(): Promise<LeftGroup>;
  /** The life of a process of another user's, which this user may not signal. */
  foreign(): ExactProcess;
  /** Ends whatever the world started. */
  end(): Promise<void>;
}

function known<Value>(read: Read<Value>): Value {
  if (read.kind !== "known") {
    throw new Error(`expected a known read, read ${JSON.stringify(read)}`);
  }
  return read.value;
}

/** The same pid, named by a start no life of it has had: what a record of an earlier life of the number holds. */
function earlierLifeOf(life: ExactProcess): ExactProcess {
  const start = parseProcessStart(`1${life.start}`);
  if (start === undefined) {
    throw new Error("no earlier start");
  }
  return { pid: life.pid, start };
}

/** Runs one test in a world of its own, ended however the test ends: integration tests run concurrently. */
async function inWorld(
  makeWorld: () => SignalWorld,
  body: (world: SignalWorld) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  try {
    await body(world);
  } finally {
    await world.end();
  }
}

function lifeTests(makeWorld: () => SignalWorld): void {
  test("a running life is alive by its start, unknown by its pid alone, and is sent a signal and ends", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const child = await world.running();
      const life = known(world.signals.lifeOf(child.pid));
      expect(world.signals.presenceOf(life)).toBe("alive");
      expect(world.signals.presenceOf({ pid: child.pid })).toBe("unknown");
      expect(world.signals.signal(life, "SIGTERM")).toBe("sent");
      expect(await child.hasEnded(ENDS_WITHIN_MS)).toBe(true);
    }));

  test("a process that ended and was reaped is absent and gone, and is sent nothing", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const pid = await world.reaped();
      expect(world.signals.lifeOf(pid)).toEqual({ kind: "absent" });
      expect(world.signals.presenceOf({ pid })).toBe("gone");
    }));

  test("a running process named by another life's start is gone, and is sent nothing", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const child = await world.running();
      const earlier = earlierLifeOf(known(world.signals.lifeOf(child.pid)));
      expect(world.signals.presenceOf(earlier)).toBe("gone");
      expect(world.signals.signal(earlier, "SIGTERM")).toBe("gone");
      expect(await child.hasEnded(UNTOUCHED_MS)).toBe(false);
    }));

  test("a zombie of the life asked about is gone, its life over, and sent nothing; by its pid alone never gone", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const life = await world.zombie();
      expect(world.signals.lifeOf(life.pid).kind).toBe("unreadable");
      expect(world.signals.presenceOf(life)).toBe("gone");
      expect(world.signals.presenceOf({ pid: life.pid })).toBe("unknown");
      expect(world.signals.signal(life, "SIGTERM")).toBe("gone");
    }));

  test("a process of another user's is alive by its start and refuses the signal, and has no life to act on", () =>
    inWorld(makeWorld, (world: SignalWorld) => {
      const life = world.foreign();
      expect(world.signals.lifeOf(life.pid).kind).toBe("unreadable");
      expect(world.signals.presenceOf(life)).toBe("alive");
      expect(world.signals.signal(life, "SIGCONT")).toBe("refused");
      return Promise.resolve();
    }));

  test("a number no process can have is unknown, never gone", () =>
    inWorld(makeWorld, (world: SignalWorld) => {
      for (const pid of [0, -1, PAST_LARGEST_PID]) {
        expect(world.signals.lifeOf(pid).kind).toBe("unreadable");
        expect(world.signals.presenceOf({ pid })).toBe("unknown");
        expect(world.signals.groupPresenceOf(pid)).toBe("unknown");
        expect(world.signals.signalGroup({ pgid: pid, leader: { kind: "unread" } }, "SIGTERM")).toBe(
          "unknown",
        );
      }
      return Promise.resolve();
    }));
}

function leaderTests(makeWorld: () => SignalWorld): void {
  test("a group led by a running life is sent the signal and ends, then is gone", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const child = await world.running();
      const { start } = known(world.signals.lifeOf(child.pid));
      const group = { pgid: child.pid, leader: { kind: "life", start } } as const;
      expect(world.signals.groupPresenceOf(child.pid)).toBe("known");
      expect(world.signals.signalGroup(group, "SIGTERM")).toBe("sent");
      expect(await child.hasEnded(ENDS_WITHIN_MS)).toBe(true);
      expect(world.signals.signalGroup(group, "SIGTERM")).toBe("gone");
    }));

  test("a group whose number another life holds is gone, and that life is sent nothing", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const child = await world.running();
      const earlier = earlierLifeOf(known(world.signals.lifeOf(child.pid)));
      const byLife = { pgid: child.pid, leader: { kind: "life", start: earlier.start } } as const;
      const byReapedChild = { pgid: child.pid, leader: { kind: "child", isReaped: true } } as const;
      expect(world.signals.signalGroup(byLife, "SIGTERM")).toBe("gone");
      expect(world.signals.signalGroup(byReapedChild, "SIGTERM")).toBe("gone");
      expect(await child.hasEnded(UNTOUCHED_MS)).toBe(false);
    }));

  test("an unreaped child's group is sent the signal", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const child = await world.running();
      const group = { pgid: child.pid, leader: { kind: "child", isReaped: false } } as const;
      expect(world.signals.signalGroup(group, "SIGTERM")).toBe("sent");
      expect(await child.hasEnded(ENDS_WITHIN_MS)).toBe(true);
    }));
}

function memberTests(makeWorld: () => SignalWorld): void {
  test("a group whose leader is a zombie is reached through its live member, then is gone", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const { pgid, member } = await world.zombieLed();
      const group = { pgid, leader: { kind: "unread" } } as const;
      expect(world.signals.signalGroup(group, "SIGTERM")).toBe("sent");
      expect(await member.hasEnded(ENDS_WITHIN_MS)).toBe(true);
      expect(world.signals.signalGroup(group, "SIGTERM")).toBe("gone");
    }));

  test("a child's group is reached through its live member after the child is reaped, then is gone", () =>
    inWorld(makeWorld, async (world: SignalWorld) => {
      const { pgid, member } = await world.reapedLed();
      const group = { pgid, leader: { kind: "child", isReaped: true } } as const;
      expect(world.signals.signalGroup(group, "SIGTERM")).toBe("sent");
      expect(await member.hasEnded(ENDS_WITHIN_MS)).toBe(true);
      expect(world.signals.signalGroup(group, "SIGTERM")).toBe("gone");
    }));

  describe.skipIf(!makeWorld().canRunAsAnother)("where this user may run a command as another user", () => {
    test("a child's group whose one live member this user ran as another user is sent the signal, then is gone", () =>
      inWorld(makeWorld, async (world: SignalWorld) => {
        const { pgid, member } = await world.runAsAnotherLed();
        const group = { pgid, leader: { kind: "child", isReaped: true } } as const;
        expect(world.signals.signalGroup(group, "SIGTERM")).toBe("sent");
        expect(await member.hasEnded(ENDS_WITHIN_MS)).toBe(true);
        expect(world.signals.signalGroup(group, "SIGTERM")).toBe("gone");
      }));
  });
}

/** Registers the suite for one ProcessSignals, given a world that makes the situations it asks about. */
export function processSignalsContract(name: string, makeWorld: () => SignalWorld): void {
  describe(`ProcessSignals: ${name}`, () => {
    lifeTests(makeWorld);
    leaderTests(makeWorld);
    memberTests(makeWorld);
  });
}

export type { LeftGroup, SignalChild, SignalWorld };
