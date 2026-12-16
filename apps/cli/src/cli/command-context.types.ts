import type { SeatdClient } from "@seatd/client/seatd-client";
import type { CliEnvironment } from "./cli-environment.types.ts";
import type { ReportContext } from "./report.service.ts";

/** What a command handler is given: a connection already opened as the token says, and where to report. */
export interface CommandContext {
  readonly client: SeatdClient;
  readonly report: ReportContext;
  readonly environment: CliEnvironment;
  /** A seat wait starts its budget before connecting. */
  readonly deadlineMs?: number | undefined;
}
