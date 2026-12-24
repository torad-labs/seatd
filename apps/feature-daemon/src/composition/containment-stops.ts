import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { createPidControl } from "#adapters/process-signals/pid-control.adapter.ts";
import type { OwnProcess, OwnProcesses } from "#adapters/session-containment/own-processes.ts";
import type { HeldTerminals } from "#features/seats/held-terminals.service.ts";
import type { PidControl } from "#features/seats/seat-pipe.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { DaemonConfig } from "./daemon-config.ts";

/*
 * What the stops the daemon makes itself are built from, whichever containment holds its seats (`containment.ts`): the
 * host's processes as a stop reads and signals them, how long it waits before its kill, and the daemon's own
 * processes, which no stop signals.
 */

const DEFAULT_SCOPE_STOP_SECONDS = 8;
const MILLIS_PER_SECOND = 1000;

/** What a stop is built from beside the config. */
interface StopHost {
  readonly host: { readonly facts: ProcessFacts };
  readonly logger: Logger;
  /** The terminal holder's side of the launcher, which knows the holder's process; none when the daemon has no holder. */
  readonly holding: Pick<HeldTerminals, "holderProcess"> | undefined;
}

/** What a stop reads, signals and waits through. */
interface StopParts {
  readonly facts: ProcessFacts;
  readonly pids: PidControl;
  readonly logger: Logger;
  readonly stopTimeoutMs: number;
  readonly ownProcesses: OwnProcesses;
}

/** How long a stop waits before the kill of what ignores it. */
function stopTimeoutMsOf(config: DaemonConfig): number {
  const seconds = config.seatLimits.scopeLimits.stopTimeoutSeconds ?? DEFAULT_SCOPE_STOP_SECONDS;
  return seconds * MILLIS_PER_SECOND;
}

/** The daemon, and the holder that answered it last. */
function ownProcessesOf(config: DaemonConfig, holding: StopHost["holding"]): readonly OwnProcess[] {
  const daemon: OwnProcess = { pid: config.pid };
  const holder = holding?.holderProcess;
  if (holder === undefined || holder.kind === "brokenWelcome") {
    return [daemon];
  }
  if (holder.kind === "life") {
    return [daemon, holder.life];
  }
  return [daemon, { pid: holder.pid }];
}

function stopPartsOf(config: DaemonConfig, { host, logger, holding }: StopHost): StopParts {
  const { facts } = host;
  return {
    facts,
    pids: createPidControl({ signals: createProcessSignals({ facts }), facts }),
    logger,
    stopTimeoutMs: stopTimeoutMsOf(config),
    ownProcesses: () => ownProcessesOf(config, holding),
  };
}

export { stopPartsOf, stopTimeoutMsOf };
