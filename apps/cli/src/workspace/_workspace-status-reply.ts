import type { JsonValue } from "@seatd/protocol/json-value.types";

/**
 * A status reply whose activity says `assessed` the way the daemon does: the evidence carries the assessed word,
 * and protocol 1's `state` reports an unknown assessment as working.
 */
export function statusReply(seat: string, assessed: string | undefined): JsonValue {
  let activity: JsonValue = null;
  if (assessed !== undefined) {
    let state = assessed;
    if (assessed === "unknown") {
      state = "working";
    }
    const evidence = {
      state: assessed,
      reason: "the test said so",
      coverage: "tree",
      sampledAt: Date.now(),
      processCount: 1,
      cpuDeltaTicks: null,
      terminalInputCount: 0,
      uncertainties: [],
    };
    activity = { state, source: "process", observedAt: Date.now(), lastOutputAt: null, evidence };
  }
  return {
    ok: true,
    result: {
      seat,
      activity,
      process: { pid: 1, hasExited: false, exitCode: null, signal: null },
      processSource: "process",
      screen: null,
      screenSource: "none",
      episode: null,
      episodeSource: "none",
      declaration: null,
      declarationSource: "none",
      lastAssistant: { text: "", source: "none" },
    },
  };
}
