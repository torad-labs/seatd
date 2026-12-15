import { describe, expect, test } from "bun:test";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { type DoneFacts, decideDone, type RunFacts, readRun, refusalReason } from "./done.policy.ts";
import type { DoneRecord, DoneRun, RunReading } from "./done.types.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name: ${raw}`);
  }
  return parsed.value;
}

function isEpisodeId(value: number): value is EpisodeId {
  return Number.isInteger(value) && value > 0;
}

function episode(value: number): EpisodeId {
  if (!isEpisodeId(value)) {
    throw new Error(`not an episode id: ${value}`);
  }
  return value;
}

const SEAT = seatNamed("builder-a");
const THE_RUN = 7;
const DONE_AT = 5;
const RUN: DoneRun = { seat: SEAT, episode: episode(THE_RUN), isPipe: false, isIsolated: false };
const RECORD: DoneRecord = {
  episode: episode(THE_RUN),
  seat: SEAT,
  result: "shipped",
  doneAt: DONE_AT,
  workId: "w1",
};
const CLEAR = { queued: 0, unconfirmed: 0, turns: 0 };

const BASE: DoneFacts = {
  caller: SEAT,
  principal: "seat:builder-a",
  run: RUN,
  recorded: undefined,
  currentWork: undefined,
  clearedWork: undefined,
  askedWork: undefined,
  undelivered: CLEAR,
};

/** Each row: the facts that differ from a live, idle seat with no work, and the decision's kind or refusal slug. */
const DONE_TABLE: readonly (readonly [string, Partial<DoneFacts>, string])[] = [
  ["a live, idle seat with no work is accepted", {}, "accept"],
  ["the host is refused", { caller: undefined, principal: "host" }, "not-a-seat"],
  ["a seat with no live run is refused", { run: undefined }, "not-running"],
  ["a run that recorded a Done answers its receipt", { recorded: RECORD, askedWork: "other" }, "repeat"],
  [
    "a repeat wins over undelivered work",
    { recorded: RECORD, undelivered: { ...CLEAR, queued: 1 } },
    "repeat",
  ],
  ["a pipe seat is refused", { run: { ...RUN, isPipe: true } }, "pipe-seat"],
  ["a disposable seat is refused", { run: { ...RUN, isIsolated: true } }, "isolated-seat"],
  ["the current work named is accepted", { currentWork: "w2", askedWork: "w2" }, "accept"],
  ["another work id is refused", { currentWork: "w2", askedWork: "w1" }, "work-mismatch"],
  ["no work id while the run has one is refused", { currentWork: "w2" }, "work-mismatch"],
  ["a work id while the run has none is refused", { askedWork: "w1" }, "work-mismatch"],
  [
    "the work a later message without one cleared is refused as superseded",
    { clearedWork: "w1", askedWork: "w1" },
    "work-superseded",
  ],
  ["other work than the cleared one is a mismatch", { clearedWork: "w1", askedWork: "w2" }, "work-mismatch"],
  ["no work id once the work was cleared is accepted", { clearedWork: "w1" }, "accept"],
  [
    "no work id once the work was cleared still waits for the later message",
    { clearedWork: "w1", undelivered: { ...CLEAR, queued: 1 } },
    "undelivered-work",
  ],
  ["a queued message refuses it", { undelivered: { ...CLEAR, queued: 1 } }, "undelivered-work"],
  [
    "a typed, unconfirmed message refuses it",
    { undelivered: { ...CLEAR, unconfirmed: 1 } },
    "undelivered-work",
  ],
  ["an inbox turn not yet taken refuses it", { undelivered: { ...CLEAR, turns: 1 } }, "undelivered-work"],
];

function outcomeOf(facts: DoneFacts): string {
  const decision = decideDone(facts);
  if (decision.kind === "refuse") {
    return refusalReason(decision.refusal).split(":")[0] ?? "";
  }
  return decision.kind;
}

describe("a seat's Done", () => {
  test.each(DONE_TABLE)("%s", (_title, change, expected) => {
    expect(outcomeOf({ ...BASE, ...change })).toBe(expected);
  });

  test("a repeat answers the first record, not the repeat's text", () => {
    expect(decideDone({ ...BASE, recorded: RECORD })).toEqual({ kind: "repeat", record: RECORD });
  });

  test("an undelivered refusal names every count", () => {
    const decision = decideDone({ ...BASE, undelivered: { queued: 2, unconfirmed: 1, turns: 3 } });
    expect(decision.kind === "refuse" && refusalReason(decision.refusal)).toBe(
      "undelivered-work: 2 message(s) queued, 1 typed but not yet confirmed, 3 inbox turn(s) not yet taken",
    );
  });
});

const ENDED = { reason: "killed", at: 9, exitCode: undefined, signal: "SIGTERM" };

const RUN_BASE: RunFacts = {
  seat: SEAT,
  episode: episode(THE_RUN),
  episodeSeat: SEAT,
  isLive: true,
  record: undefined,
  end: undefined,
  workId: undefined,
  lastRefusal: undefined,
};

const READ_TABLE: readonly (readonly [string, Partial<RunFacts>, RunReading["state"]])[] = [
  ["a live run with no Done is running", {}, "running"],
  ["a recorded Done is done while the run still lives", { record: RECORD }, "done"],
  ["a recorded Done is done after the run ended", { isLive: false, end: ENDED, record: RECORD }, "done"],
  ["an ended run with no Done is exited", { isLive: false, end: ENDED }, "exited"],
  ["a run neither live nor stamped is unknown", { isLive: false }, "unknown"],
  ["a seat with no run is unknown", { episode: undefined, episodeSeat: undefined }, "unknown"],
  ["a run the store does not have is unknown", { episodeSeat: undefined }, "unknown"],
  [
    "another seat's run is unknown, even with a Done",
    { episodeSeat: seatNamed("other"), record: RECORD },
    "unknown",
  ],
];

describe("reading one run", () => {
  test.each(READ_TABLE)("%s", (_title, change, expected) => {
    expect(readRun({ ...RUN_BASE, ...change }).state).toBe(expected);
  });

  test("an exited run carries the end the store stamped, and nothing more", () => {
    expect(readRun({ ...RUN_BASE, isLive: false, end: ENDED })).toEqual({
      state: "exited",
      seat: SEAT,
      episode: episode(THE_RUN),
      end: ENDED,
    });
  });
});
