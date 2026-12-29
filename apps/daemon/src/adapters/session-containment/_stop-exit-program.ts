import { createCryptoIdSource } from "@seatd/host/crypto-id-source.adapter";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidControl, PidIdentity } from "#features/seats/seat-pipe.port.ts";
import type { StartedProgram } from "#features/seats/seat-scopes.contract.ts";
import { hostFacts, launchOf, pidsOver, programArgv, type Started, startIn } from "./_session-worlds.ts";
import { createSessionScopes } from "./seat-scopes.adapter.ts";

/*
 * A daemon that exits while its stop has a seat frozen (scope-stop-exit.integration.test.ts): it starts a seat whose
 * leader ignores the hangup, writes the leader's and its child's pids, and stops the seat. The first SIGSTOP the stop
 * sends ends the program on the loop's next turn, as a shutdown's deadline or an exit from other work would end the
 * daemon between the freeze and the kill. Signals go through the session world's `pidsOver`, bound to each start as
 * the daemon's are.
 */

/** The exit that says the stop froze something before the program left; a stop that froze nothing exits 0. */
const FROZE_EXIT = 3;
const ROOT_TAG_HEX = 8;
const STOP_TIMEOUT_MS = 1000;

/** The signals, ending the program on the turn after the first SIGSTOP they send. */
function exitingAfterFreeze(pids: Pick<PidControl, "signal">): Pick<PidControl, "signal"> {
  return {
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> => {
      const sent = pids.signal(target, signal);
      if (signal === "SIGSTOP") {
        setImmediate((): void => {
          process.exit(FROZE_EXIT);
        });
      }
      return sent;
    },
  };
}

const scopes = createSessionScopes({
  facts: hostFacts,
  pids: exitingAfterFreeze(pidsOver(hostFacts)),
  ids: createCryptoIdSource(),
  logger: createMemoryLogger(),
  root: { tag: `r${crypto.randomUUID().slice(0, ROOT_TAG_HEX)}`, isDefault: false },
  stopTimeoutMs: STOP_TIMEOUT_MS,
  ownProcesses: () => [{ pid: process.pid }],
});
const launch = launchOf(scopes, "stop-exit");
const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
const program: StartedProgram = await startIn(started, {
  launch,
  argv: programArgv({ kind: "ignoresStop" }),
});
await Bun.write(Bun.stdout, `${JSON.stringify({ leader: program.leader, child: program.child })}\n`);
await scopes.stop(launch.scope);
process.exit(0);
