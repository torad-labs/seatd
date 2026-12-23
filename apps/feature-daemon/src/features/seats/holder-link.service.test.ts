import { describe, expect, test } from "bun:test";
import {
  connected,
  decoder,
  encoder,
  exitOf,
  HUNG_UP_UNSEEN,
  retry,
  settle,
  spawned,
  terminalOf,
  warnings,
} from "./_held-terminals-world.ts";
import { DEFAULT_HOLDING_LIMITS } from "./held-terminals.service.ts";
import type { SeatSignal } from "./seat.types.ts";
import type { ReplayStep } from "./terminal-holder.port.ts";

/*
 * A lost connection to the terminal holder (20-terminal-holder.md section 6.4), over the memory holder:
 * the same holder replays its seats' output and takes their pending controls; a new holder ends the
 * old seats. The cases past the retry window live in holder-presence.service.test.ts.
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
  test("reconnect delivers the actual exit of one seat and releases only the seat disposed while offline", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const { process: released } = await spawned(world, "eli-2");
    const terminal = terminalOf(world, released.pid);
    const seen = exitOf(process);
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();
    terminalOf(world, process.pid).end({ code: 3, signal: undefined });
    released[Symbol.dispose]();
    expect(terminal.isOpen).toBe(true);
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    expect(seen.exit).toEqual({ code: 3, signal: undefined });
    expect(world.heard.endings).toEqual([]);
    expect(terminal.isOpen).toBe(false);
    expect(world.holder.terminals.map((seat) => seat.pid)).toEqual([process.pid]);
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

describe("untracked terminals cleaned up on reconnect", () => {
  test("a reconnect closes an orphan but preserves tracked and deliberately left terminals", async () => {
    const world = await connected();
    const { process: tracked } = await spawned(world, "eli-1");
    const { process: leftProcess } = await spawned(world, "eli-2");
    const trackedTerminal = terminalOf(world, tracked.pid);
    const leftTerminal = terminalOf(world, leftProcess.pid);
    world.holding.leave(leftProcess);

    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    // Another controller creates a real terminal the disconnected daemon knows nothing about.
    world.holder.isReachable = true;
    const guest = await world.holder.connect({
      output: () => undefined,
      exited: () => undefined,
      stopping: () => undefined,
      disconnected: () => undefined,
    });
    if (!guest.ok) {
      throw new Error(guest.error.reason);
    }
    const orphan = await guest.value.spawn({ ...trackedTerminal.spawn, tag: { seat: "eli-orphan" } });
    if (!orphan.ok) {
      throw new Error(orphan.error.reason);
    }
    guest.value.detach();
    const orphanTerminal = terminalOf(world, orphan.value.pid);
    expect(orphanTerminal.isOpen).toBe(true);
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(orphanTerminal.isOpen).toBe(false);
    expect(world.holder.terminals.map(({ pid }) => pid)).toEqual([tracked.pid, leftProcess.pid]);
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
  test("a signal flood cannot evict a peer's controls; each seat keeps its last size and coalesces repeats", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const terminal = terminalOf(world, process.pid);
    const { process: peer } = await spawned(world, "eli-2");
    const peerTerminal = terminalOf(world, peer.pid);
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    peer.resize({ cols: 100, rows: 30 });
    peer.resize({ cols: 120, rows: 40 });
    peer.signal("SIGINT");
    peer.signal("SIGINT");
    peer.signal("SIGKILL");
    process.signal("SIGTERM");
    for (let index = 0; index < SIGNALS_PAST_THE_CAP; index += 1) {
      process.signal(ALTERNATING[index % ALTERNATING.length] ?? "SIGHUP");
    }

    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);

    expect(terminal.signals).toHaveLength(MAX_PENDING_SIGNALS);
    expect(terminal.signals).toEqual(
      Array.from({ length: MAX_PENDING_SIGNALS / 2 }, () => ALTERNATING).flat(),
    );
    expect(peerTerminal.size).toEqual({ cols: 120, rows: 40 });
    expect(peerTerminal.signals).toEqual(["SIGINT", "SIGKILL"]);

    // A second outage cannot replay the first outage's controls.
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();
    process.signal("SIGINT");
    process.signal("SIGINT");
    process.signal("SIGTERM");
    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    expect(terminal.signals.slice(MAX_PENDING_SIGNALS)).toEqual(["SIGINT", "SIGTERM"]);
  });
});
