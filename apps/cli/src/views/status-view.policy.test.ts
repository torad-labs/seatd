import { describe, expect, test } from "bun:test";
import type { StatusActivity, StatusResult } from "@seatd/protocol/verb-results-status";
import { PLAIN_LOOK } from "../style/_plain-look.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { clockText } from "./age-text.policy.ts";
import { statusBlock } from "./status-view.policy.ts";

const NARROW_CELLS = 40;
const LAST_TEXT_ROWS = 3;
const OBSERVED_AT = 3000;
const LAST_OUTPUT_EPOCH_MS = 1_760_700_000_000;
const ACTIVE_SILENCE_MS = 45_000;
const LONG_LINE: string = "x".repeat(NARROW_CELLS * 2);

const status: StatusResult = {
  seat: "b",
  process: { pid: 7, hasExited: false, exitCode: undefined, signal: undefined },
  processSource: "process",
  screen: { hash: "9f2c" },
  screenSource: "screen",
  episode: undefined,
  episodeSource: "none",
  declaration: { provider: "claude", workDir: "/w", model: undefined, effort: "high" },
  declarationSource: "declaration",
  lastAssistant: { text: `line one\n${LONG_LINE}`, source: "transcript" },
  work: undefined,
};

const evidenced: StatusActivity = {
  state: "working",
  source: "process",
  observedAt: OBSERVED_AT,
  lastOutputAt: undefined,
  evidence: {
    state: "unknown",
    reason: "Sleeping does not establish intent.",
    coverage: "tree",
    sampledAt: OBSERVED_AT,
    processCount: 1,
    cpuDeltaTicks: undefined,
    terminalInputCount: 0,
    uncertainties: ["Detached work may be unobserved."],
  },
};

/** The panel's rows as a pipe prints them, the frame's sides dropped. */
function rowsOf(result: StatusResult, look: Look = PLAIN_LOOK): string[] {
  return statusBlock(result, look)
    .map(plainText)
    .slice(1, -1)
    .map((line) => line.slice(2, -2).trimEnd());
}

test("a narrow status keeps the incomplete-screen warning and shortens long last text to fit", () => {
  const flagged = { ...status, screen: { hash: "9f2c", isIncomplete: true as const } };
  expect(rowsOf(flagged)).toContain(
    "screen       9f2c  output missing; may not match the terminal  [screen]",
  );
  const lines = statusBlock(flagged, { ...PLAIN_LOOK, width: NARROW_CELLS }).map(plainText);
  expect(lines[0]).toStartWith("╭─ b ─");
  // The frame's sides and both its edges end at the same cell.
  expect(lines.map((line) => Bun.stringWidth(line))).toEqual(lines.map(() => NARROW_CELLS));
  expect(lines.join("\n")).toContain("output missing");
  expect(lines.at(-2)).toEndWith("x… │");
  expect(lines.at(-LAST_TEXT_ROWS)).toStartWith("│     line one");
});

describe("what a person reads of a seat under pressure", () => {
  test("only a seat under pressure has a warning row, with current and cumulative causes", () => {
    expect(rowsOf(status).some((row) => row.startsWith("pressure"))).toBe(false);
    const rows = rowsOf({
      ...status,
      pressure: {
        inputBlocked: "holderBacklogged",
        inputRefused: [
          { reason: "holderBacklogged", count: 3 },
          { reason: "holderLost", count: 1 },
        ],
        outputGaps: 2,
      },
    });
    expect(rows).toContain(
      "pressure     input refused now: holder not reading; input refused this run: holder not reading 3, lost mid-send, may be typed 1; output dropped this run: 2",
    );
    const unfamiliar = rowsOf({
      ...status,
      pressure: { inputRefused: [{ reason: "holderAsleep", count: 1 }] },
    });
    expect(unfamiliar).toContain("pressure     input refused this run: holderAsleep 1");
    const colored = statusBlock(
      { ...status, pressure: { outputGaps: 1 } },
      { ...PLAIN_LOOK, isColor: true },
    ).find((line) => plainText(line).includes("output dropped"));
    expect(colored?.some((piece) => typeof piece !== "string" && piece.tone === "warn")).toBe(true);
  });
});

describe("what a person reads of a status", () => {
  test("the status title and evidence agree on assessed activity, making no claim without it", () => {
    expect(rowsOf(status)).toEqual([
      "process      pid 7, running  [process]",
      "screen       9f2c  [screen]",
      "episode      none  [none]",
      "declaration  claude /w, model -, effort high  [declaration]",
      "last         [transcript]",
      "    line one",
      `    ${LONG_LINE}`,
    ]);
    expect(plainText(statusBlock(status, PLAIN_LOOK)[0] ?? [])).toStartWith("╭─ b ─");
    const head = plainText(statusBlock({ ...status, activity: evidenced }, PLAIN_LOOK)[0] ?? []);
    expect(head).toStartWith("╭─ b · unknown ─");
    const rows = rowsOf({ ...status, activity: evidenced });
    expect(rows.slice(0, 2)).toEqual([
      "activity     unknown  [process]",
      "evidence     Sleeping does not establish intent.",
    ]);
    expect(rows).toContain("uncertainty  Detached work may be unobserved.");
    // An older daemon's activity has no evidence behind it.
    const bare: StatusActivity = {
      state: "waiting",
      source: "profile",
      observedAt: OBSERVED_AT,
      lastOutputAt: undefined,
    };
    const older = rowsOf({ ...status, activity: bare, work: "feature/staged-checks" });
    expect(older.slice(0, 2)).toEqual([
      "activity     waiting  [profile]",
      "process      pid 7, running  [process]",
    ]);
    expect(older).toContain("work         feature/staged-checks");
  });

  test("a declaration the daemon holds but cannot read is named as damaged, not passed off as none", () => {
    expect(rowsOf({ ...status, declaration: undefined, declarationSource: "damaged" })).toContain(
      "declaration  stored but cannot be read  [damaged]",
    );
    expect(rowsOf({ ...status, declaration: undefined, declarationSource: "none" })).toContain(
      "declaration  none  [none]",
    );
  });
});

test("a process that ended says how", () => {
  const exited = { pid: 7, hasExited: true, exitCode: 3, signal: undefined };
  const exitedActivity = { ...evidenced, state: "dead" as const, lastOutputAt: LAST_OUTPUT_EPOCH_MS };
  expect(rowsOf({ ...status, process: exited, activity: exitedActivity })).toContain(
    "process      pid 7, exited 3  [process]",
  );
  expect(
    rowsOf({ ...status, process: exited, activity: exitedActivity }).some((r) => r.startsWith("output")),
  ).toBe(false);
  const activeActivity = {
    ...evidenced,
    lastOutputAt: LAST_OUTPUT_EPOCH_MS,
    silenceMs: ACTIVE_SILENCE_MS,
  };
  expect(rowsOf({ ...status, activity: activeActivity })).toContain(
    "output       silent 45s, last 2025-10-17T11:20:00.000Z",
  );
  const signalled = { pid: 7, hasExited: true, exitCode: undefined, signal: "SIGKILL" };
  expect(rowsOf({ ...status, process: signalled })).toContain(
    "process      pid 7, ended by SIGKILL  [process]",
  );
});

describe("what a person reads of a status from a daemon newer than this build", () => {
  test("every source this build does not know prints as unknown, and the declaration is not passed off as none", () => {
    const rows = rowsOf({
      ...status,
      processSource: "unknown",
      screenSource: "unknown",
      episodeSource: "unknown",
      declaration: undefined,
      declarationSource: "unknown",
      lastAssistant: { text: "x", source: "unknown" },
    });
    expect(rows).toEqual([
      "process      pid 7, running  [unknown]",
      "screen       9f2c  [unknown]",
      "episode      none  [unknown]",
      "declaration  unknown  [unknown]",
      "last         [unknown]",
      "    x",
    ]);
    expect(rowsOf({ ...status, declarationSource: "unknown" })).toContain(
      "declaration  claude /w, model -, effort high  [unknown]",
    );
  });
});

/** When the seat's process started, and fourteen minutes later, when the person reads its status. */
const STARTED_AT = 1_795_000_000_000;
const RAN_FOR_MS = 840_000;
const READ_AT: number = STARTED_AT + RAN_FOR_MS;
const LAUNCH_ROWS = 4;

describe("what a person reads of a seat whose program draws nothing", () => {
  test("what it runs, where, which seat started it and how long ago come before the last text", () => {
    const startedAt = STARTED_AT;
    const rows = rowsOf({
      ...status,
      launch: {
        argv: ["/usr/bin/claude", "--print", "review the diff"],
        isArgvCut: false,
        workDir: "/w/checkd",
        requester: "seat:lead-a",
        startedAt,
      },
    }).map((row) => row.replace(clockText(startedAt), "<clock>"));
    // The panel ends with the last text's row and its two lines, under the launch's four.
    expect(rows.slice(-LAST_TEXT_ROWS - LAUNCH_ROWS, -LAST_TEXT_ROWS)).toEqual([
      "runs         /usr/bin/claude --print 'review the diff'",
      "in           /w/checkd",
      "started by   seat lead-a",
      "started      <clock>",
    ]);
    const aged = statusBlock(
      {
        ...status,
        launch: { argv: undefined, isArgvCut: false, workDir: "/w", requester: undefined, startedAt },
      },
      PLAIN_LOOK,
      { now: READ_AT },
    ).map(plainText);
    expect(aged.some((line) => line.includes(`started      14m ago, at ${clockText(startedAt)}`))).toBe(true);
    expect(aged.some((line) => line.includes("runs         not started yet"))).toBe(true);
    expect(aged.some((line) => line.includes("started by   unknown"))).toBe(true);
  });
});
