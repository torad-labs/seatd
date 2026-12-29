import { describe, expect, test } from "bun:test";
import { EXACT_STOP_OBSERVE_MS, type KillableProcess, killProcessExactly } from "@seatd/host/exact-stop";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";

/* The kill behind an exact stop, over a process handle the test drives. A kill that returns proves nothing. */

interface FakeProcess extends KillableProcess {
  readonly sent: string[];
  /** The process ends as Bun reports it: its codes are set, then `exited` settles. */
  end(how: { readonly exitCode: number | null; readonly signalCode: string | number | null }): void;
  /** `exited` fails instead of settling. */
  breakExit(reason: Error): void;
}

interface Rig {
  readonly fake: FakeProcess;
  readonly clock: ReturnType<typeof createManualClock>;
  readonly logger: ReturnType<typeof createMemoryLogger>;
  stop(): ReturnType<typeof killProcessExactly>;
}

/** What the process does when SIGKILL is sent: nothing (a swallowed ESRCH, a detached poller), a kill, or a throw. */
type OnKill = "nothing" | "dies" | "dies-by-another-signal" | "exits-on-its-own" | Error;

function rig(options: {
  readonly onKill: OnKill;
  readonly start?: { readonly exitCode: number | null; readonly signalCode: string | number | null };
}): Rig {
  const sent: string[] = [];
  let settle: () => void = (): void => undefined;
  let fail: (reason: Error) => void = (): void => undefined;
  const exited = new Promise<void>((resolve: () => void, reject: (reason: Error) => void): void => {
    settle = resolve;
    fail = reject;
  });
  const state = { exitCode: options.start?.exitCode ?? null, signalCode: options.start?.signalCode ?? null };
  const end = (how: { exitCode: number | null; signalCode: string | number | null }): void => {
    state.exitCode = how.exitCode;
    state.signalCode = how.signalCode;
    settle();
  };
  const fake: FakeProcess = {
    pid: 4321,
    get exitCode(): number | null {
      return state.exitCode;
    },
    get signalCode(): string | number | null {
      return state.signalCode;
    },
    exited,
    sent,
    end,
    breakExit: (reason: Error): void => fail(reason),
    kill: (signal: "SIGKILL"): void => {
      sent.push(signal);
      if (options.onKill instanceof Error) {
        throw options.onKill;
      }
      if (options.onKill === "dies") {
        end({ exitCode: null, signalCode: "SIGKILL" });
      } else if (options.onKill === "dies-by-another-signal") {
        end({ exitCode: null, signalCode: "SIGTERM" });
      } else if (options.onKill === "exits-on-its-own") {
        end({ exitCode: 0, signalCode: null });
      }
    },
  };
  const clock = createManualClock(0);
  const logger = createMemoryLogger();
  return { fake, clock, logger, stop: () => killProcessExactly(fake, { clock, logger }) };
}

describe("the exact kill that is delivered", () => {
  test("immediate and later confirmation each require one SIGKILL and the matching exit", async () => {
    for (const onKill of ["dies", "nothing"] as const) {
      const world = rig({ onKill });
      const stopping = world.stop();
      if (onKill === "nothing") {
        world.fake.end({ exitCode: null, signalCode: 9 });
      }
      expect(await stopping, onKill).toEqual({ ok: true, value: undefined });
      expect(world.fake.sent, onKill).toEqual(["SIGKILL"]);
    }
  });
});

describe("the exact kill that is not delivered", () => {
  test("a kill that returns while the process lives on is no delivery: it is refused when no end is seen in time", async () => {
    const world = rig({ onKill: "nothing" });
    const stopping = world.stop();
    world.clock.advance(EXACT_STOP_OBSERVE_MS);
    expect(await stopping).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("not seen to end") },
    });
    expect(world.fake.sent).toEqual(["SIGKILL"]);
  });

  test("neither a natural exit nor a different fatal signal confirms the kill", async () => {
    for (const onKill of ["dies-by-another-signal", "exits-on-its-own"] as const) {
      const world = rig({ onKill });
      expect(await world.stop(), onKill).toMatchObject({
        ok: false,
        error: { reason: expect.stringContaining("not SIGKILL") },
      });
    }
  });

  test("an already reaped or signalled process is not killed a second time", async () => {
    const finished = [
      ["exited", { exitCode: 0, signalCode: null }],
      ["ended by a signal", { exitCode: null, signalCode: "SIGTERM" }],
      ["ended by SIGKILL already", { exitCode: null, signalCode: "SIGKILL" }],
      ["ended by a numbered signal", { exitCode: null, signalCode: 9 }],
    ] as const;
    for (const [name, start] of finished) {
      const world = rig({ onKill: "dies", start });
      expect(await world.stop()).toEqual({ ok: false, error: { reason: "the process has already ended" } });
      expect(world.fake.sent, name).toEqual([]);
    }
  });
});

describe("the exact kill that fails", () => {
  test("a kill the system refuses is a refusal with its reason, logged, and no wait follows", async () => {
    const world = rig({ onKill: new Error("EPERM: operation not permitted") });
    expect(await world.stop()).toEqual({
      ok: false,
      error: { reason: "the kill failed: EPERM: operation not permitted" },
    });
    expect(world.logger.lines().at(-1)).toMatchObject({
      level: "warn",
      message: "an exact stop could not kill the terminal process",
      fields: { pid: 4321, reason: "EPERM: operation not permitted" },
    });
  });

  test("an exit that cannot be read is a refusal, never delivered", async () => {
    const world = rig({ onKill: "nothing" });
    const stopping = world.stop();
    world.fake.breakExit(new Error("the exit promise failed"));
    expect(await stopping).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("the exit promise failed") },
    });
  });
});
