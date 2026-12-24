import { describe, expect, test } from "bun:test";
import {
  connected,
  createWorld,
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
  type World,
  warnings,
} from "./_held-terminals-world.ts";
import { DEFAULT_HOLDING_LIMITS } from "./held-terminals.service.ts";

/*
 * What the host says of the holder's process once the holder has been unreachable past the reconnect window
 * (20-terminal-holder.md section 6.4), over the memory holder and the memory host: seats end only when that very
 * process is gone. A live holder, and one the host cannot answer for, keep every seat and are retried.
 */

const UNKNOWN =
  "the terminal holder stayed unreachable past the window, and whether its process is still there cannot be told; keeping seats alive and retrying";
const ANOTHER_LIFE =
  "the terminal holder stayed unreachable past the window, and its pid has a process whose start is not the one read when it answered; whether that is the holder cannot be told; keeping seats alive and retrying";
/** One past what pid_t holds. */
const PAST_LARGEST_PID = 2_147_483_648;
/** Not a whole number. */
const HALF = 0.5;

/** The holder stops answering, its connection drops, and retries run two past the window. */
async function lostPastTheWindow(world: World): Promise<void> {
  world.holder.isReachable = false;
  world.holder.dropConnection();
  await settle();
  for (let attempt = 1; attempt <= RETRIES_IN_THE_WINDOW + 2; attempt += 1) {
    await retry(world, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
  }
}

/** The warnings that kept seats past the window, with the presence each said. */
function keptWarnings(world: World): { message: string; presence: unknown }[] {
  return world.logger
    .lines()
    .filter((line) => line.level === "warn" && line.message.includes("keeping seats alive"))
    .map((line) => ({ message: line.message, presence: line.fields?.presence }));
}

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

describe("a process at the holder's pid under a start other than the one read when it answered", () => {
  test("keeps every seat and says so: another life of the number and this life read another way look alike", async () => {
    const world = await connected();
    const { process } = await spawned(world, "eli-1");
    const seen = exitOf(process);
    // The memory host gives the pid a new start: a pid given again, or a start read in another unit or after a sleep.
    world.processes.end(HOLDER_PID);
    world.processes.run(HOLDER_PID);
    await lostPastTheWindow(world);

    expect(world.heard.endings).toEqual([]);
    expect(seen.exit).toBeUndefined();
    expect(world.logger.errors()).toEqual([]);
    expect(keptWarnings(world)).toEqual([{ message: ANOTHER_LIFE, presence: "unknown" }]);

    world.processes.end(HOLDER_PID);
    await retry(world, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
    expect(world.heard.endings).toEqual([process]);
    expect(seen.exit).toEqual(HUNG_UP_UNSEEN);
  });
});

describe("a holder whose life could not be read when it answered, as an older record without a start", () => {
  test("its pid alone keeps every seat while a process has it, and they end once none does", async () => {
    const world = createWorld();
    world.processes.obscure(HOLDER_PID);
    await world.holding.takeOver();
    const { process } = await spawned(world, "eli-1");
    world.processes.reveal(HOLDER_PID);
    await lostPastTheWindow(world);

    expect(world.heard.endings).toEqual([]);
    expect(keptWarnings(world)).toEqual([{ message: UNKNOWN, presence: "unknown" }]);

    world.processes.end(HOLDER_PID);
    await retry(world, DEFAULT_HOLDING_LIMITS.backgroundRetryMs);
    expect(world.heard.endings).toEqual([process]);
  });
});

describe("a welcome whose pid cannot name a process, unreachable past the window", () => {
  // The numbers the boolean reading this replaced held never alive, so a dead holder's seats were still cleaned up.
  test("an invalid welcome pid cannot extend the retry window", async () => {
    for (const holderPid of [0, -1, Number.NaN, HALF, PAST_LARGEST_PID, -HOLDER_PID]) {
      const label = `holder pid: ${holderPid}`;
      const world = await connected({ holderPid });
      const { process } = await spawned(world, "eli-1");
      const seen = exitOf(process);
      world.holder.isReachable = false;
      world.holder.dropConnection();
      await settle();

      for (let attempt = 1; attempt < RETRIES_IN_THE_WINDOW; attempt += 1) {
        await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
      }
      expect(world.heard.endings, label).toEqual([]);
      await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
      expect(world.heard.endings, label).toEqual([process]);
      expect(seen.exit, label).toEqual(HUNG_UP_UNSEEN);
      expect(world.logger.errors(), label).toContain(
        "the terminal holder stayed unreachable; every seat it held has ended",
      );
    }
  });
});
