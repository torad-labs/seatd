import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { EXACT_STOP_OBSERVE_MS, type KillableProcess, killProcessExactly } from "./exact-kill.policy.ts";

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
  test("is ok only after the process is seen to end by SIGKILL", async () => {
    const world = rig({ onKill: "dies" });
    expect(await world.stop()).toEqual({ ok: true, value: undefined });
    expect(world.fake.sent).toEqual(["SIGKILL"]);
  });

  test("is ok when the process ends by SIGKILL a moment after the kill returns", async () => {
    const world = rig({ onKill: "nothing" });
    const stopping = world.stop();
    world.fake.end({ exitCode: null, signalCode: 9 });
    expect(await stopping).toEqual({ ok: true, value: undefined });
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

  test("a process that ended by another signal was not stopped by this kill", async () => {
    const world = rig({ onKill: "dies-by-another-signal" });
    expect(await world.stop()).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("not by this SIGKILL") },
    });
  });

  test("a process that exited on its own as the kill came was not stopped by it", async () => {
    const world = rig({ onKill: "exits-on-its-own" });
    expect(await world.stop()).toMatchObject({ ok: false });
  });

  test.each([
    ["exited", { exitCode: 0, signalCode: null }],
    ["ended by a signal", { exitCode: null, signalCode: "SIGTERM" }],
    ["ended by SIGKILL already", { exitCode: null, signalCode: "SIGKILL" }],
    ["ended by a numbered signal", { exitCode: null, signalCode: 9 }],
  ])("sends nothing to a process that has %s, and refuses", async (_name, start) => {
    const world = rig({ onKill: "dies", start });
    expect(await world.stop()).toEqual({ ok: false, error: { reason: "the process has already ended" } });
    expect(world.fake.sent).toEqual([]);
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
