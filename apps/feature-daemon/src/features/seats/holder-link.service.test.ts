import { describe, expect, test } from "bun:test";
import type { Result } from "#kernel/result.ts";
import {
  connected,
  decoder,
  encoder,
  exitOf,
  HUNG_UP_UNSEEN,
  RETRIES_IN_THE_WINDOW,
  retry,
  settle,
  spawned,
  specFor,
  terminalOf,
  warnings,
} from "./_held-terminals-world.ts";
import { DEFAULT_HOLDING_LIMITS } from "./held-terminals.service.ts";
import type { SeatSignal } from "./seat.types.ts";
import type { HolderConnection, HolderEvents, HolderRefusal, ReplayStep } from "./terminal-holder.port.ts";

/*
 * A lost connection to the terminal holder (20-terminal-holder.md section 6.4), over the memory holder:
 * it is retried for 10 s, after which the seats that lived through it carry on, those a new holder does
 * not know end, and past the window every seat ends while retrying goes on in the background.
 */

/** A replay step as the test reads it: an output's text, or `resize`. */
function stepText(step: ReplayStep): string {
  if (step.kind === "output") {
    return decoder.decode(step.bytes);
  }
  return "resize";
}

describe("a lost connection to the same holder", () => {
  test("within the window the process lives on, its screen is rebuilt, and writes meanwhile were refused, never sent later, and logged once", async () => {
    const world = await connected();
    const { process, read } = await spawned(world, "eli-1");
    const terminal = terminalOf(world, process.pid);
    terminal.emit(encoder.encode("before "));
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    const refused = ["lost one", "lost two"].map((text) => process.write(encoder.encode(text), "caller"));
    terminal.emit(encoder.encode("during"));
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(refused.map((outcome) => !outcome.ok && outcome.error)).toEqual([
      "holderUnreachable",
      "holderUnreachable",
    ]);
    expect(warnings(world.logger, "a write to a seat was refused: the terminal holder is unreachable")).toBe(
      1,
    );
    expect(terminal.written).toEqual([]);
    expect(world.heard.endings).toEqual([]);
    expect(world.heard.rebuilds.map((rebuild) => rebuild.process)).toEqual([process]);
    // The seats hear the same holder answered, after what it still holds.
    expect(world.heard.answers).toEqual([false]);
    const steps = world.heard.rebuilds[0]?.replay.steps ?? [];
    expect(steps.map(stepText)).toEqual(["before ", "during"]);

    terminal.emit(encoder.encode("after"));
    expect(process.write(encoder.encode("typed"), "caller")).toEqual({ ok: true, value: undefined });
    expect(read).toEqual(["before ", "after"]);
    expect(terminal.written.map((bytes) => decoder.decode(bytes))).toEqual(["typed"]);
  });
});

describe("what changed while the connection was down", () => {
  test("a process that exited while the connection was down is handed the exit it had", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();
    terminalOf(world, process.pid).end({ code: 3, signal: undefined });
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    expect(seen.exit).toEqual({ code: 3, signal: undefined });
    expect(world.heard.endings).toEqual([]);
  });

  test("a terminal let go while the connection was down is released once the holder answers", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();
    process[Symbol.dispose]();
    expect(world.holder.terminals).toHaveLength(1);
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    expect(world.holder.terminals).toEqual([]);
  });
});

describe("a holder that came back as a new instance", () => {
  test("ends every seat with no code and no signal, the seat told first, and spawns work again", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    world.holder.crash();
    await settle();
    world.holder.start();
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(world.heard.endings).toEqual([process]);
    expect(seen.exit).toEqual(HUNG_UP_UNSEEN);
    // The seats hear a new holder answered, once every process the old one kept has ended.
    expect(world.heard.answers).toEqual([true]);
    const next = await spawned(world, "eli-2");
    expect(terminalOf(world, next.process.pid).isOpen).toBe(true);
  });
});

describe("a live stalled holder unreachable past the window", () => {
  test("while the holder PID is still alive past 10 s, every seat stays alive and reconnects when it answers", async () => {
    const world = await connected();
    const { process, read } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    const terminal = terminalOf(world, process.pid);
    world.isHolderPidAlive = true;
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    for (let attempt = 1; attempt <= RETRIES_IN_THE_WINDOW + 2; attempt += 1) {
      await retry(world, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
    }
    expect(world.heard.endings).toEqual([]);
    expect(seen.exit).toBeUndefined();
    expect(
      warnings(
        world.logger,
        "the terminal holder stayed unreachable past the window, but its process is still alive; keeping seats alive and retrying",
      ),
    ).toBe(1);

    terminal.emit(encoder.encode("during-stall"));
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);

    expect(world.heard.endings).toEqual([]);
    expect(seen.exit).toBeUndefined();
    expect(world.heard.rebuilds.map((rebuild) => rebuild.process)).toEqual([process]);
    terminal.emit(encoder.encode("after-stall"));
    expect(read).toEqual(["after-stall"]);
  });
});

describe("a confirmed-dead holder unreachable past the window", () => {
  test("when the holder PID is confirmed dead past the window, every seat ends and retrying continues in the background", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    world.isHolderPidAlive = false;
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    for (let attempt = 1; attempt < RETRIES_IN_THE_WINDOW; attempt += 1) {
      await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    }
    expect(world.heard.endings).toEqual([]);
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    expect(world.heard.endings).toEqual([process]);
    expect(seen.exit).toEqual(HUNG_UP_UNSEEN);
    expect(world.logger.errors()).toContain(
      "the terminal holder stayed unreachable; every seat it held has ended",
    );
    expect((await world.holding.launcher.spawn(specFor("eli-2"))).ok).toBe(false);

    const connectionsBefore = world.holder.connections;
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    expect(world.holder.connections).toBe(connectionsBefore);
    await retry(world, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
    expect(world.holder.connections).toBe(connectionsBefore + 1);
    expect((await world.holding.launcher.spawn(specFor("eli-2"))).ok).toBe(true);
  });
});

describe("pending controls replayed across reconnect", () => {
  test("latest resize and queued signals sent during disconnect are replayed on reconnect to the same holder", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const terminal = terminalOf(world, process.pid);
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    process.resize({ cols: 100, rows: 30 });
    process.resize({ cols: 120, rows: 40 });
    process.signal("SIGINT");
    process.signal("SIGKILL");

    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(terminal.size).toEqual({ cols: 120, rows: 40 });
    expect(terminal.signals).toEqual(["SIGINT", "SIGKILL"]);
  });
});

describe("untracked terminals cleaned up on reconnect", () => {
  test("an untracked terminal left on the holder (such as an in-flight spawn) is released on reconnect while left terminals stay untouched", async () => {
    const world = await connected();
    const { process: tracked } = await spawned(world, "eli-1");
    const { process: leftProcess } = await spawned(world, "eli-2");
    const trackedTerminal = terminalOf(world, tracked.pid);
    const leftTerminal = terminalOf(world, leftProcess.pid);
    world.holding.leave(leftProcess);

    const released: number[] = [];
    const baseConnect = world.holder.connect;
    const orphanId = 999;
    world.holder.connect = async (events: HolderEvents): Promise<Result<HolderConnection, HolderRefusal>> => {
      const result = await baseConnect(events);
      if (!result.ok) {
        return result;
      }
      const inner = result.value;
      return {
        ok: true,
        value: {
          ...inner,
          held: [
            ...inner.held,
            {
              id: orphanId,
              pid: 9999,
              size: { cols: 80, rows: 24 },
              tag: { seat: "eli-orphan" },
              spawnedAt: 1,
              offset: 0,
              exit: undefined,
              replay: { size: { cols: 80, rows: 24 }, steps: [], isTruncated: false },
            },
          ],
          release: (id: number): void => {
            released.push(id);
            inner.release(id);
          },
        },
      };
    };

    world.holder.dropConnection();
    await settle();

    expect(released).toEqual([orphanId]);
    expect(trackedTerminal.isOpen).toBe(true);
    expect(leftTerminal.isOpen).toBe(true);
  });
});

/** The most signals a terminal keeps while the holder is away, and a run of them long enough to pass it. */
const MAX_PENDING_SIGNALS = 64;
const SIGNALS_PAST_THE_CAP = 100;
/** Two signals that differ, sent in turn so no two in a row are alike. */
const ALTERNATING: readonly SeatSignal[] = ["SIGHUP", "SIGQUIT"];

describe("bounded pending signals across a long outage", () => {
  test("the same signal twice in a row is kept once, and only the latest signals are replayed", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const terminal = terminalOf(world, process.pid);
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    process.signal("SIGINT");
    process.signal("SIGINT");
    process.signal("SIGTERM");
    for (let index = 0; index < SIGNALS_PAST_THE_CAP; index += 1) {
      process.signal(ALTERNATING[index % ALTERNATING.length] ?? "SIGHUP");
    }

    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(terminal.signals).toHaveLength(MAX_PENDING_SIGNALS);
    expect(terminal.signals.at(-1)).toBe("SIGQUIT");
    expect(terminal.signals).not.toContain("SIGINT");

    const next = await spawned(world, "eli-2");
    const nextTerminal = terminalOf(world, next.process.pid);
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();
    next.process.signal("SIGINT");
    next.process.signal("SIGINT");
    next.process.signal("SIGTERM");
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    expect(nextTerminal.signals).toEqual(["SIGINT", "SIGTERM"]);
  });
});
