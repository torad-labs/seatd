import type { StatusResult } from "@seatd/protocol/verb-results-status";
import type { WebAccessMode } from "../control/web-access.types.ts";

export function accessLabel(mode: WebAccessMode): "Control" | "Watch" {
  if (mode === "control") {
    return "Control";
  }
  return "Watch";
}

export function failureText(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function activityLabel(status: StatusResult): string {
  if (status.activity !== undefined) {
    const { evidence } = status.activity;
    if (evidence !== undefined) {
      return evidence.state;
    }
    return status.activity.state;
  }
  if (status.process.hasExited) {
    return "dead";
  }
  return "running";
}

export function historyLabel(
  isTruncated: boolean,
): "Newest retained rows · earlier text omitted" | "Retained history and current screen" {
  if (isTruncated) {
    return "Newest retained rows · earlier text omitted";
  }
  return "Retained history and current screen";
}
