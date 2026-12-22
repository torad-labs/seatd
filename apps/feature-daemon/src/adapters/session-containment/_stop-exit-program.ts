import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidControl, PidIdentity, PidOnly, PidPresence } from "#features/seats/seat-pipe.port.ts";
import type { StartedProgram } from "#features/seats/seat-scopes.contract.ts";
import type { TokenBytes } from "#kernel/id-source.port.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { hostFacts, pidsOver, programArgv, type Started, startIn } from "./_session-worlds.ts";
import { createSessionScopes } from "./seat-scopes.adapter.ts";

/*
 * A daemon that exits while its stop has a seat frozen (scope-stop-exit.integration.test.ts): it starts a seat whose
 * leader ignores the hangup, writes the leader's and its child's pids, and stops the seat. The first SIGSTOP the stop
 * sends ends the program on the loop's next turn, as a shutdown's deadline or an exit from other work would end the
 * daemon between the freeze and the kill. Signals go through the session world's PidControl, bound to each start as
 * the daemon's is.
 */

/** The exit that says the stop froze something before the program left; a stop that froze nothing exits 0. */
const FROZE_EXIT = 3;
const HEX_RADIX = 16;
const HEX_DIGITS_PER_BYTE = 2;
const ROOT_TAG_HEX = 8;
const STOP_TIMEOUT_MS = 1000;

/** A PidControl that ends the program on the turn after the first SIGSTOP it sends. */
function exitingAfterFreeze(pids: PidControl): PidControl {
  return {
    startOf: (pid: number): Promise<string | undefined> => pids.startOf(pid),
    presenceOf: (target: PidIdentity | PidOnly): Promise<PidPresence> => pids.presenceOf(target),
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
  ids: {
    uuid: (): string => crypto.randomUUID(),
    token: (bytes: TokenBytes): string =>
      Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
        byte.toString(HEX_RADIX).padStart(HEX_DIGITS_PER_BYTE, "0"),
      ).join(""),
  },
  logger: createMemoryLogger(),
  root: { tag: `r${crypto.randomUUID().slice(0, ROOT_TAG_HEX)}`, isDefault: false },
  stopTimeoutMs: STOP_TIMEOUT_MS,
  ownProcesses: () => [{ pid: process.pid }],
});
const seat = parseSeatName("stop-exit");
if (!seat.ok) {
  throw new Error("bad seat name stop-exit");
}
const launch = scopes.prepare(seat.value, {});
if (launch === undefined) {
  throw new Error("no launch for stop-exit");
}
const started: Started = { subprocesses: [], pids: [], scopes: new Set() };
const program: StartedProgram = await startIn(started, {
  launch,
  argv: programArgv({ kind: "ignoresStop" }),
});
await Bun.write(Bun.stdout, `${JSON.stringify({ leader: program.leader, child: program.child })}\n`);
await scopes.stop(launch.scope);
process.exit(0);
