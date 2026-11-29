import type { HolderIdentity } from "@seatd/holder-protocol/holder-messages.types";
import type { TerminalTable } from "#features/terminals/terminal-table.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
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
  readonly replayBytes: number;
}

export interface HolderServer extends ServerConnectionHandler {
  /** The holder is stopping and sends SIGKILL in `deadlineMs`: it tells the controller, and each one after. */
  announceStopping(deadlineMs: number): void;
  /** Settles once nothing waits unsent to the controller, or at once when there is none. */
  flushed(): Promise<void>;
  /** Ends every connection once what it has queued is written, and refuses each new one. */
  close(): void;
}
