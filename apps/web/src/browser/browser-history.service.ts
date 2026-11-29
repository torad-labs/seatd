import { MAX_CAPTURE_LINES, readCaptureResult } from "@seatd/protocol/verb-capture";
import { readStatusResult } from "@seatd/protocol/verb-results-status";
import { activityLabel, historyLabel } from "./browser-labels.policy.ts";
import { BrowserReplyError } from "./browser-reply-error.adapter.ts";
import type { BrowserView } from "./browser-view.adapter.ts";
import type { BrowserWire } from "./browser-wire.adapter.ts";

export async function readActivity(catalog: BrowserWire, seat: string): Promise<string | undefined> {
  try {
    const result = readStatusResult(await catalog.call("status", { seat }));
    if (!result.ok) {
      throw new Error("Cannot read the seat status.");
    }
    return activityLabel(result.value);
  } catch (error) {
    if (error instanceof BrowserReplyError && error.code === "UNKNOWN_SEAT") {
      return undefined;
    }
    throw error;
  }
}

export async function captureHistory(options: {
  seat: string;
  catalog: BrowserWire;
  view: BrowserView;
  isCurrent(): boolean;
}): Promise<void> {
  options.view.historyText({ text: "", state: "Loading history…" });
  try {
    const result = readCaptureResult(
      await options.catalog.call("capture", { seat: options.seat, lines: MAX_CAPTURE_LINES }),
    );
    if (!options.isCurrent()) {
      return;
    }
    if (!result.ok) {
      throw new Error("Cannot read terminal history.");
    }
    options.view.historyText({ text: result.value.text, state: historyLabel(result.value.isTruncated) });
  } catch (error) {
    if (!options.isCurrent()) {
      return;
    }
    options.view.historyText({ text: "", state: "History could not load. Try Refresh." });
    throw error;
  }
}
