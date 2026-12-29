import { scopeText } from "@seatd/protocol/changed-scope";
import { assessedActivityState } from "@seatd/protocol/status-activity";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import type { WebAccessMode } from "../control/web-access.types.ts";

function activityWord(status: StatusResult): string {
  if (status.activity !== undefined) {
    return assessedActivityState(status.activity);
  }
  if (status.process.hasExited) {
    return "dead";
  }
  return "running";
}

export function accessLabel(mode: WebAccessMode): "Control" | "Watch" {
  if (mode === "control") {
    return "Control";
  }
  return "Watch";
}

/** A seat as the seat list names it. */
export function rosterLabel(row: SeatRow): string {
  return `${row.seat}${scopeText(row)}`;
}

export function activityLabel(status: StatusResult): string {
  return `${activityWord(status)}${scopeText(status)}`;
}

/** The evidence behind a seat's activity, a line for each part of it. */
export function activityDetails(status: StatusResult): string {
  const lines: string[] = [];
  const evidence = status.activity?.evidence;
  if (evidence === undefined) {
    lines.push(`${activityLabel(status)} · Detailed evidence is unavailable from this daemon.`);
  } else {
    lines.push(
      `${activityLabel(status)} · ${evidence.reason}`,
      `Observed ${new Date(evidence.sampledAt).toLocaleTimeString()} · ${evidence.coverage} coverage`,
      `${evidence.processCount} processes · ${evidence.terminalInputCount} terminal input waits`,
    );
    if (evidence.uncertainties.length > 0) {
      lines.push(`Uncertainty: ${evidence.uncertainties.join("; ")}`);
    }
  }
  if (status.hasChangedScope === true) {
    lines.push("The program moved out of this seat's scope, so its limits no longer hold the program.");
  }
  return lines.join("\n");
}

export function historyLabel(
  isTruncated: boolean,
): "Newest retained rows · earlier text omitted" | "Retained history and current screen" {
  if (isTruncated) {
    return "Newest retained rows · earlier text omitted";
  }
  return "Retained history and current screen";
}
