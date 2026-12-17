import { describe, expect, test } from "bun:test";
import {
  connected,
  encoder,
  exitOf,
  HOLDER_PID,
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

/*
 * What the host says of the holder's process once the holder has been unreachable past the reconnect window
 * (20-terminal-holder.md section 6.4), over the memory holder and the memory host: seats end only when that very
 * process is gone. A live holder, and one the host cannot answer for, keep every seat and are retried.
 */

describe("a live stalled holder unreachable past the window", () => {
  test("while the holder PID is still alive past 10 s, every seat stays alive and reconnects when it answers", async () => {
    const world = await connected();
    const { process, read } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    const terminal = terminalOf(world, process.pid);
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
    world.processes.end(HOLDER_PID);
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

describe("a holder whose process the host cannot answer for, unreachable past the window", () => {
  test("every seat stays alive, the answer is logged once as unknown, and the seats reconnect when it answers", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    world.processes.obscure(HOLDER_PID);
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    for (let attempt = 1; attempt <= RETRIES_IN_THE_WINDOW + 2; attempt += 1) {
      await retry(world, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
    }
    expect(world.heard.endings).toEqual([]);
    expect(seen.exit).toBeUndefined();
    expect(world.logger.errors()).toEqual([]);
    const unknown = world.logger
      .lines()
      .filter((line) => line.level === "warn" && line.fields?.presence === "unknown");
    expect(unknown.map((line) => line.message)).toEqual([
      "the terminal holder stayed unreachable past the window, and whether its process is still there cannot be told; keeping seats alive and retrying",
    ]);

    world.holder.isReachable = true;
    await retry(world, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
    expect(world.heard.endings).toEqual([]);
    expect(world.heard.rebuilds.map((rebuild) => rebuild.process)).toEqual([process]);
  });
});

describe("a holder whose pid another process was given, unreachable past the window", () => {
  test("the holder's own process is gone, so every seat ends, though the number runs again", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    world.processes.end(HOLDER_PID);
    world.processes.run(HOLDER_PID);
    world.holder.isReachable = false;
    world.holder.dropConnection();
    await settle();

    for (let attempt = 1; attempt <= RETRIES_IN_THE_WINDOW; attempt += 1) {
      await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    }
    expect(world.heard.endings).toEqual([process]);
    expect(seen.exit).toEqual(HUNG_UP_UNSEEN);
  });
});
