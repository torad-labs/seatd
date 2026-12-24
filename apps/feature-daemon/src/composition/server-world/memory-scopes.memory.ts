import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import type {
  ScopeLaunch,
  ScopeLimits,
  ScopeStopOutcome,
  SeatScopes,
  SurvivorScan,
} from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** What the scopes' host is: whether it caps seats, and how a stop ends the leader its scope held. */
interface MemoryScopesHost {
  readonly isCapping: boolean;
  endLeader(pid: number): void;
}

/** The containment: the memory scopes, with a survivor scan the test can hold as a slow host's scan holds it. */
export interface MemoryScopes extends SeatScopes {
  /** Who is in the scopes. */
  readonly membership: ContainmentMembership;
  /**
   * From now on every stop of the scope `seat` runs in fails and leaves the scope running, as a
   * host's stop fails on a scope whose process will not die. The seat service retries the stop
   * on its clock, and once its last attempt fails the seat is stuck.
   */
  refuseStopsOf(seat: SeatName): void;
  /** Holds every survivor scan until the returned release runs. */
  holdSurvivorScans(): () => void;
  /**
   * The next `count` scope stops fail and leave their scope running, as a host's stop that
   * fails does. The seat service retries a failed stop on its clock, so a seat whose process exited
   * keeps its name until a stop succeeds, and past its last attempt for good.
   */
  failNextStops(count: number): void;
  /** The scope's leader moved out of it and runs on, as `systemd-run --user --scope` moves the program it becomes. */
  loseLeader(scope: ScopeName): void;
}

export function createMemoryScopes(host: MemoryScopesHost): MemoryScopes {
  const inner = createSeatScopesMemory(host);
  let held: Promise<void> = Promise.resolve();
  const seatOfScope = new Map<ScopeName, SeatName>();
  const refusingSeats = new Set<SeatName>();
  return {
    capabilities: inner.capabilities,
    membership: inner.membership,
    variables: inner.variables,
    reclaimCommandOf: (scopes: readonly ScopeName[]): string => inner.reclaimCommandOf(scopes),
    prepare: (seat: SeatName, limits: ScopeLimits): ScopeLaunch | undefined => {
      const launch = inner.prepare(seat, limits);
      if (launch !== undefined) {
        seatOfScope.set(launch.scope, seat);
      }
      return launch;
    },
    stop: (scope: ScopeName, leader?: number): Promise<ScopeStopOutcome> => {
      const seat = seatOfScope.get(scope);
      if (seat !== undefined && refusingSeats.has(seat)) {
        return Promise.resolve("failed");
      }
      return inner.stop(scope, leader);
    },
    refuseStopsOf: (seat: SeatName): void => {
      refusingSeats.add(seat);
    },
    listSurvivors: async (timeoutMs: number): Promise<SurvivorScan> => {
      await held;
      return inner.listSurvivors(timeoutMs);
    },
    holdSurvivorScans: (): (() => void) => {
      const gate = Promise.withResolvers<void>();
      held = gate.promise;
      return () => gate.resolve();
    },
    failNextStops: (count: number) => inner.failNextStops(count),
    loseLeader: (scope: ScopeName) => inner.loseLeader(scope),
  };
}
