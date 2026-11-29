import { describe, expect, test } from "bun:test";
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
import type { ReplayStep } from "./terminal-holder.port.ts";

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
  test("within the window the process lives on, its screen is rebuilt, and writes meanwhile were dropped and logged once", async () => {
    const world = await connected();
    const { process, read } = await spawned(world, "eli-1");
    const terminal = terminalOf(world, process.pid);
    terminal.emit(encoder.encode("before "));
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    process.write(encoder.encode("lost one"), "caller");
    process.write(encoder.encode("lost two"), "caller");
    terminal.emit(encoder.encode("during"));
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(warnings(world.logger, "a write to a seat was dropped: the terminal holder is unreachable")).toBe(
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
    process.write(encoder.encode("typed"), "caller");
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

describe("a holder unreachable past the window", () => {
  test("every seat ends, spawns fail, and retrying goes on in the background until a holder answers", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const seen = exitOf(process);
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
