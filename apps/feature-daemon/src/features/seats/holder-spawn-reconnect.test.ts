import { describe, expect, test } from "bun:test";
import { ok, type Result } from "#kernel/result.ts";
import {
  createWorld,
  decoder,
  encoder,
  retry,
  settle,
  specFor,
  type World,
} from "./_held-terminals-world.ts";
import { DEFAULT_HOLDING_LIMITS } from "./held-terminals.service.ts";
import type {
  HeldTerminal,
  HolderConnection,
  HolderEvents,
  HolderRefusal,
  StartedTerminal,
  TerminalSpawn,
} from "./terminal-holder.port.ts";

/*
 * A spawn sent before the connection to the terminal holder dropped and answered after it came back
 * (20-terminal-holder.md section 6.4): the same holder still holds the terminal it started, which is kept for the
 * spawn, while a holder in a new life knows nothing of it, whatever terminal of the same id it lists.
 */

const ORPHAN_ID = 999;
const ORPHAN_PID = 9999;

/** A terminal the holder lists under `id` that this daemon never asked for. */
function listedTerminal(id: number): HeldTerminal {
  return {
    id,
    pid: ORPHAN_PID,
    size: { cols: 80, rows: 24 },
    tag: { seat: "eli-orphan" },
    spawnedAt: 1,
    offset: 0,
    exit: undefined,
    replay: { size: { cols: 80, rows: 24 }, steps: [], isTruncated: false },
  };
}

/**
 * The memory holder, with its first connection's spawn answers held until `answer()`, as a holder whose `spawned`
 * frame is still on its way when the connection drops; later connections list `extra` terminals too, and note
 * every release they send.
 */
function withHeldSpawnAnswers(
  world: World,
  extra: readonly HeldTerminal[],
): { answer(): void; readonly released: number[] } {
  const answered = Promise.withResolvers<void>();
  const released: number[] = [];
  const baseConnect = world.holder.connect;
  let connections = 0;
  world.holder.connect = async (events: HolderEvents): Promise<Result<HolderConnection, HolderRefusal>> => {
    const result = await baseConnect(events);
    if (!result.ok) {
      return result;
    }
    connections += 1;
    const inner = result.value;
    if (connections === 1) {
      return ok({
        ...inner,
        spawn: async (request: TerminalSpawn): Promise<Result<StartedTerminal, { reason: string }>> => {
          const started = await inner.spawn(request);
          await answered.promise;
          return started;
        },
      });
    }
    return ok({
      ...inner,
      held: [...inner.held, ...extra],
      release: (id: number): void => {
        released.push(id);
        inner.release(id);
      },
    });
  };
  return { answer: (): void => answered.resolve(), released };
}

describe("a spawn whose answer straddles a reconnect", () => {
  test("to the same holder, its terminal is kept for it, and other untracked terminals go once it settles", async () => {
    const world = createWorld();
    const held = withHeldSpawnAnswers(world, [listedTerminal(ORPHAN_ID)]);
    await world.holding.takeOver();
    const pending = world.holding.launcher.spawn(specFor("eli-1"));
    await settle();
    const [terminal] = world.holder.terminals;
    if (terminal === undefined) {
      throw new Error("the holder started no terminal for the spawn");
    }

    world.holder.dropConnection();
    await settle();
    expect(world.heard.answers).toEqual([false]);
    expect(held.released).toEqual([]);
    expect(terminal.isOpen).toBe(true);

    held.answer();
    const started = await pending;
    if (!started.ok) {
      throw new Error(started.error.reason);
    }
    expect(terminal.isOpen).toBe(true);
    expect(held.released).toEqual([ORPHAN_ID]);
    started.value.write(encoder.encode("typed"), "caller");
    expect(terminal.written.map((bytes) => decoder.decode(bytes))).toEqual(["typed"]);
  });

  test("to a new holder instance, it fails, though the new holder lists a terminal of the same id", async () => {
    const world = createWorld();
    const held = withHeldSpawnAnswers(world, [listedTerminal(1)]);
    await world.holding.takeOver();
    const pending = world.holding.launcher.spawn(specFor("eli-1"));
    await settle();
    expect(world.holder.terminals.map((terminal) => terminal.id)).toEqual([1]);

    world.holder.crash();
    await settle();
    world.holder.start();
    await retry(world, DEFAULT_HOLDING_LIMITS.retryMs);
    expect(world.heard.answers).toEqual([true]);

    held.answer();
    expect(await pending).toMatchObject({ ok: false, error: { kind: "launchFailed" } });
  });
});
