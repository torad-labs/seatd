import { expect, test } from "bun:test";
import { connected, settle, spawned, terminalOf, type World } from "#features/seats/_held-terminals-world.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import { EXIT_EVIDENCE_WAIT_MS } from "#features/seats/seat-control.service.ts";
import type { MemoryTerminal } from "#features/seats/terminal-holder.memory.ts";
import type { HolderEvents, TerminalHolder } from "#features/seats/terminal-holder.port.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { ok } from "#kernel/result.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { createSeatWorld, type SeatWorld } from "./_seat-world.ts";

/*
 * A Stop by episode of a seat the terminal holder kept, taken over by a next daemon. The holder's terminal is the
 * evidence: a Stop is true only for a terminal that ended under it. Where the holder cannot be asked, the daemon ends the
 * process itself by its recorded life, and answers false, with nothing sent or queued, where the host names no such life.
 */

interface Kept {
  readonly episode: EpisodeId;
  readonly pid: number;
  readonly terminal: MemoryTerminal;
}

function holderEdge(world: World, cut: { isArmed: boolean } | undefined): TerminalHolder {
  return {
    connect: async (events: HolderEvents): ReturnType<TerminalHolder["connect"]> => {
      const link = await world.holder.connect(events);
      if (!link.ok) {
        return link;
      }
      return ok({
        ...link.value,
        stopExact: (id: number): Promise<boolean> => {
          if (cut?.isArmed === true) {
            cut.isArmed = false;
            world.holder.dropConnection();
          }
          return link.value.stopExact?.(id) ?? Promise.resolve(false);
        },
      });
    },
  };
}

/**
 * Two held seats, the second named as the first's episode ID, taken over by a next daemon that holds the link. The host
 * names their processes to that daemon only where `isHostNaming`, as any host does its own user's.
 */
async function takenOver(
  options: { readonly cut?: { isArmed: boolean }; readonly isHostNaming?: boolean } = {},
): Promise<{ previous: World; world: SeatWorld; target: Kept; legacy: Kept }> {
  const { cut, isHostNaming } = options;
  const previous = await connected();
  const holding = createHeldTerminals({
    holder: holderEdge(previous, cut),
    clock: previous.clock,
    logger: previous.logger,
    limits: DEFAULT_HOLDING_LIMITS,
    processes: previous.processes,
  });
  const world = createSeatWorld({ holding, ...(isHostNaming === true && { lives: previous.processes }) });
  const keep = async (name: string): Promise<Kept> => {
    const { process } = await spawned(previous, name);
    previous.processes.run(process.pid);
    const episode = world.episodes.open({
      seat: seatNamed(name),
      provider: "/usr/bin/claude",
      pid: process.pid,
      scope: undefined,
      startedAt: previous.clock.now(),
      label: undefined,
      labels: {},
    });
    return { episode, pid: process.pid, terminal: terminalOf(previous, process.pid) };
  };
  const target = await keep("child");
  const legacy = await keep(formatSeatId(target.episode));
  previous.holding.detach();
  await world.seats.takeOver();
  return { previous, world, target, legacy };
}

test("an adopted legacy seat named like another's ID never receives the other episode's Stop", async () => {
  const { world, target, legacy } = await takenOver();

  expect((await world.seats.killEpisode(target.episode)).isStopped).toBe(true);
  expect(target.terminal.signals).toEqual(["SIGKILL"]);
  expect(target.terminal.exit).toEqual({ code: undefined, signal: "SIGKILL" });
  expect((await world.seats.killEpisode(target.episode)).isStopped).toBe(false);
  expect(legacy.terminal.signals).toEqual([]);
  expect(legacy.terminal.exit).toBeUndefined();
  expect(world.seats.isAlive(seatNamed(formatSeatId(target.episode)))).toBe(true);
});

test("a held seat whose holder link is down is ended by its process's own life, with nothing queued for the holder", async () => {
  const { previous, world, target, legacy } = await takenOver({ isHostNaming: true });
  previous.holder.isReachable = false;
  previous.holder.dropConnection();
  await settle();

  const stopping = world.seats.killEpisode(target.episode);
  await settle();
  world.clock.advance(EXIT_EVIDENCE_WAIT_MS);

  expect(await stopping).toEqual({ isStopped: true, exit: undefined });
  expect(previous.processes.sent).toEqual([{ target: "process", id: target.pid, signal: "SIGKILL" }]);
  expect(target.terminal.signals).toEqual([]);
  expect(world.seats.isAlive(seatNamed("child"))).toBe(false);
  expect(world.stampOf(target.episode)?.reason).toBe("killed");
  expect(previous.processes.lifeOf(legacy.pid).kind).toBe("known");
});

test("a held seat whose holder link is down, and whose process the host cannot name, is refused, with no signal sent or queued", async () => {
  const { previous, world, target } = await takenOver();
  previous.holder.isReachable = false;
  previous.holder.dropConnection();
  await settle();

  expect((await world.seats.killEpisode(target.episode)).isStopped).toBe(false);

  expect(target.terminal.signals).toEqual([]);
  expect(target.terminal.exit).toBeUndefined();
  expect(world.seats.isAlive(seatNamed("child"))).toBe(true);
});

test("losing the holder during Stop answers once without preventing a fresh Stop of the same episode", async () => {
  const cut = { isArmed: true };
  const { target, legacy, world } = await takenOver({ cut });
  expect((await world.seats.killEpisode(target.episode)).isStopped).toBe(false);
  await settle();
  expect(target.terminal.exit).toBeUndefined();
  expect(target.terminal.signals).toEqual([]);
  expect(world.seats.isAlive(seatNamed("child"))).toBe(true);

  expect((await world.seats.killEpisode(target.episode)).isStopped).toBe(true);
  expect(target.terminal.exit?.signal).toBe("SIGKILL");
  expect(legacy.terminal.signals).toEqual([]);
});
