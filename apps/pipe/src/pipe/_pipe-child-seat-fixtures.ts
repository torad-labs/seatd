import { ok, type Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { isJsonRecord } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { ChildSeatClient } from "./pipe-child-seats.service.ts";

function makeRow(overrides: Partial<SeatRow> & { readonly seat: string }): SeatRow {
  return {
    pid: 100,
    episodeLabel: undefined,
    hasExited: false,
    exitCode: undefined,
    signal: undefined,
    workDir: "/repo",
    group: undefined,
    activity: "working",
    work: undefined,
    isPipe: false,
    launchedAs: undefined,
    requester: undefined,
    ...overrides,
  };
}

function stopTaskLine(requestId: string | number, taskId: string): string {
  return JSON.stringify(
    Object.fromEntries([
      ["type", "control_request"],
      ["request_id", requestId],
      [
        "request",
        Object.fromEntries([
          ["subtype", "stop_task"],
          ["task_id", taskId],
        ]),
      ],
    ]),
  );
}

function createFakeSeatClient(getRows: () => readonly SeatRow[], killed: string[]): ChildSeatClient {
  return {
    listSeats: (): Promise<readonly SeatRow[]> => Promise.resolve(getRows()),
    killEpisode: (seat: string): Promise<Result<ObservedExit | undefined, string>> => {
      killed.push(seat);
      return Promise.resolve(ok(undefined));
    },
  };
}

function parseEmittedFrames(emittedRaw: readonly string[]): readonly JsonRecord[] {
  return emittedRaw
    .join("")
    .trim()
    .split("\n")
    .map((line): unknown => JSON.parse(line))
    .filter(isJsonRecord);
}

export { createFakeSeatClient, makeRow, parseEmittedFrames, stopTaskLine };
