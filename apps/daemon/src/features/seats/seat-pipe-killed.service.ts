import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { leadersBeside } from "./seat-leader-stop.service.ts";
import { type PipeLeader, stopLeader, watchOf } from "./seat-pipe-leader.service.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";

/*
 * The launches of pipe seats that were killed (docs/architecture.md). A pipe seat's caller runs outside the seat, so a kill
 * does not reach it. One killed between two programs, as in the middle of a model switch, starts the next one whatever
 * became of the seat, and only then says so. While the daemon still holds the seat, its kill ends that program too
 * (`seat-lifecycle-scope.machine.ts`). Once the seat is gone its name may be another seat's, and only the launch's
 * token says whose the program is, so the token is kept, with the scope every program of the launch is started in, and
 * the program is ended here.
 */

/** How many killed launches are remembered, the newest: far more than are between two programs at once. */
const MAX_KILLED_LAUNCHES = 1024;

/** A program a caller started, and the token of the launch it started it under. */
interface StartedProgram {
  readonly seat: SeatName;
  readonly pid: number;
  readonly token: string;
}

/** A killed seat's launch: its token (or token digest before reconnect), and the scope its programs run in. */
interface KilledLaunch {
  readonly token: string;
  readonly tokenDigest?: string | undefined;
  readonly scope: ScopeName | undefined;
}

interface KilledLaunches {
  /** Whether the seat of this name now was killed, and is held until its program has ended. */
  isKilled(seat: SeatName): boolean;
  /** Remembers the launch of a seat that lets its process go, when that seat was killed. */
  released(seat: SeatName, launch: KilledLaunch): void;
  /** Ends a program started under a killed launch, and answers why it is refused; undefined for any other launch's. */
  refusalOf(program: StartedProgram): string | undefined;
}

/** Ends a program no seat holds, with what it started, and then whatever is left in its scope; whether no stop failed. */
async function endedProgram(core: SeatCore, leader: PipeLeader): Promise<boolean> {
  const { logger, pids, scopes } = core.deps;
  const host = { logger, pids };
  const byTree = await stopLeader(host, watchOf(host, leader), leadersBeside(core));
  let byScope: ScopeStopOutcome = "gone";
  if (leader.scope !== undefined) {
    byScope = await scopes.stop(leader.scope);
  }
  return byTree !== "failed" && byScope !== "failed";
}

/** Has a program no seat holds ended. Nothing waits for that, so the log tells one that may run on. */
function endLeftover(core: SeatCore, leader: PipeLeader): void {
  const told = (reason: string): void => {
    const { seat, pid } = leader;
    core.deps.logger.warn("a program started for a killed pipe seat may still run", { seat, pid, reason });
  };
  void endedProgram(core, leader).then(
    (hasEnded) => {
      if (!hasEnded) {
        told("its stop failed");
      }
    },
    (error: unknown) => told(String(error)),
  );
}

function rememberBounded<Value>(
  map: Map<string, Value>,
  entry: { readonly key: string; readonly value: Value },
): void {
  map.set(entry.key, entry.value);
  const [oldest] = map.keys();
  if (map.size > MAX_KILLED_LAUNCHES && oldest !== undefined) {
    map.delete(oldest);
  }
}

function createKilledLaunches(
  core: SeatCore,
  tokenDigestOf?: ((token: string) => string) | undefined,
): KilledLaunches {
  const launches = new Map<string, KilledLaunch>();
  const digests = new Map<string, KilledLaunch>();
  const isKilled = (seat: SeatName): boolean => core.deps.registry.get(seat)?.isKillRequested === true;
  return {
    isKilled,
    released: (seat: SeatName, launch: KilledLaunch): void => {
      if (!isKilled(seat)) {
        return;
      }
      if (launch.token.length > 0) {
        rememberBounded(launches, { key: launch.token, value: launch });
      }
      const digest = launch.tokenDigest;
      if (digest !== undefined && digest.length > 0) {
        rememberBounded(digests, { key: digest, value: launch });
      }
    },
    refusalOf: ({ seat, pid, token }: StartedProgram): string | undefined => {
      let launch = launches.get(token);
      if (launch === undefined && tokenDigestOf !== undefined && token.length > 0) {
        launch = digests.get(tokenDigestOf(token));
      }
      if (launch === undefined) {
        return undefined;
      }
      endLeftover(core, { seat, pid, scope: launch.scope });
      return `${REFUSAL_REASON.seatKilled}, so a program started for it since is ended`;
    },
  };
}

export type { KilledLaunches };
export { createKilledLaunches };
