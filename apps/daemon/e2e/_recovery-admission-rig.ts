import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import type { ScopeLaunch, ScopeLimits, SeatScopes, SurvivorScan } from "#features/seats/seat-scopes.port.ts";
import type { TerminalHolderMemory } from "#features/seats/terminal-holder.memory.ts";
import type { HolderConnection, HolderEvents, TerminalSpawn } from "#features/seats/terminal-holder.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { awaitValue } from "./_awaits.ts";
import type { BootedDaemon, DaemonHome } from "./_harness.ts";
import { interruptedSeat, type MemoryHolderRig, SEAT } from "./_memory-holder-rig.ts";

function countSpawns(holder: TerminalHolderMemory): () => number {
  const { connect } = holder;
  const spawns: number[] = [];
  holder.connect = async (events: HolderEvents): ReturnType<TerminalHolderMemory["connect"]> => {
    const connected = await connect(events);
    if (!connected.ok) {
      return connected;
    }
    const connection = connected.value;
    return {
      ...connected,
      value: {
        ...connection,
        spawn: async (spawn: TerminalSpawn): ReturnType<HolderConnection["spawn"]> => {
          const result = await connection.spawn(spawn);
          if (result.ok) {
            spawns.push(result.value.pid);
          }
          return result;
        },
      },
    };
  };
  return (): number => spawns.length;
}

/**
 * The scopes with their survivor scans held: the first answers unknown, as a sick user bus does, so the next spawn's
 * admission must scan again, and every later scan waits until `release`. A held scan is the one wait a spawn's
 * admission has, so an automatic restoration admitted then is suspended there.
 */
function holdScans(scopes: SeatScopes): { scopes: SeatScopes; isHeld(): boolean; release(): void } {
  const held = Promise.withResolvers<void>();
  let scans = 0;
  return {
    scopes: {
      ...scopes,
      listSurvivors: async (timeoutMs: number): Promise<SurvivorScan> => {
        scans += 1;
        if (scans === 1) {
          return { kind: "unknown" };
        }
        await held.promise;
        return scopes.listSurvivors(timeoutMs);
      },
    },
    isHeld: (): boolean => scans > 1,
    release: (): void => held.resolve(),
  };
}

export async function delayedRestoration(
  rig: MemoryHolderRig,
  options: { readonly isTargetCapped: boolean },
): Promise<{
  home: DaemonHome;
  holder: TerminalHolderMemory;
  daemon: BootedDaemon;
  release(): void;
  spawnCount(): number;
}> {
  const { home, holder } = await interruptedSeat(rig);
  const memory = createSeatScopesMemory({ isCapping: true });
  const scopes: SeatScopes = {
    ...memory,
    prepare: (seat: SeatName, limits: ScopeLimits): ScopeLaunch | undefined => {
      if (seat === SEAT && !options.isTargetCapped) {
        return undefined;
      }
      return memory.prepare(seat, limits);
    },
  };
  holder.failNextSpawn("temporarily unavailable");
  const logger = createMemoryLogger();
  const earlier = await rig.bootOver(home, holder, { scopes, logger });
  await awaitValue(earlier, () => logger.lines().find((line) => line.level === "warn"), {
    what: "initial restoration failure",
  });
  await earlier.stop();
  const held = holdScans(scopes);
  const spawnCount = countSpawns(holder);
  const daemon = await rig.bootOver(home, holder, { scopes: held.scopes });
  await awaitValue(daemon, () => held.isHeld() || undefined, { what: "older automatic admission held" });
  return { home, holder, daemon, release: held.release, spawnCount };
}
