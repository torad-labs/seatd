import type { HolderIdentity } from "@seatd/holder-protocol/holder-messages.types";
import type { Clock } from "@seatd/host/clock.port";
import type { Logger } from "@seatd/host/logger.port";
import type { BuildIdentity } from "@seatd/protocol/build-identity";
import type { TerminalTable } from "#features/terminals/terminal-table.port.ts";
import type { ServerConnectionHandler } from "./socket-listener.port.ts";

export interface HolderServerDeps {
  readonly table: TerminalTable;
  readonly clock: Clock;
  readonly logger: Logger;
  /** The contents of `holder.token`. */
  readonly token: string;
  readonly protocol: number;
  readonly capabilities: readonly string[];
  readonly identity: HolderIdentity;
  /** This holder's build, which every `welcome` names. */
  readonly build: BuildIdentity;
  readonly replayBytes: number;
  /** Most unread live PTY output bytes held per terminal before oldest unread frames are evicted. Defaults to 2 MiB. */
  readonly maxTerminalUnsentBytes?: number | undefined;
  /** Most live PTY output bytes written for one terminal per round-robin turn. Defaults to 64 KiB. */
  readonly roundRobinQuantumBytes?: number | undefined;
}

export interface HolderServer extends ServerConnectionHandler {
  /** The holder is stopping and sends SIGKILL in `deadlineMs`: it tells the controller, and each one after. */
  announceStopping(deadlineMs: number): void;
  /** Settles once nothing waits unsent to the controller, or at once when there is none. */
  flushed(): Promise<void>;
  /** Ends every connection once what it has queued is written, and refuses each new one. */
  close(): void;
}
