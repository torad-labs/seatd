import { describe, expect, test } from "bun:test";
import type { StatusActivity, StatusResult } from "@seatd/protocol/verb-results-status";
import { statusWire } from "../cli/wire-json.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { clockText } from "./age-text.policy.ts";
import { statusBlock } from "./status-view.policy.ts";

const WIDE: Look = { isColor: false, isAscii: false, width: undefined, isLive: false };
const NARROW_CELLS = 40;
const LAST_TEXT_ROWS = 3;
const OBSERVED_AT = 3000;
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
function rowsOf(result: StatusResult, look: Look = WIDE): string[] {
  return statusBlock(result, look)
    .map(plainText)
    .slice(1, -1)
    .map((line) => line.slice(2, -2).trimEnd());
}

describe("what a person reads of a screen output never reached", () => {
  test("it is flagged beside its hash", () => {
    const rows = rowsOf({ ...status, screen: { hash: "9f2c", isIncomplete: true } });
    expect(rows).toContain("screen       9f2c  output missing; may not match the terminal  [screen]");
  });

  test("on a narrow terminal the flagged row still fits", () => {
    const flagged = { ...status, screen: { hash: "9f2c", isIncomplete: true as const } };
    const lines = statusBlock(flagged, { ...WIDE, width: NARROW_CELLS }).map(plainText);
    expect(lines.every((line) => Bun.stringWidth(line) <= NARROW_CELLS)).toBe(true);
    expect(lines.join("\n")).toContain("output missing");
  });
});

describe("what a person reads of a seat under pressure", () => {
  test("a quiet seat has no pressure row", () => {
    expect(rowsOf(status).some((row) => row.startsWith("pressure"))).toBe(false);
  });

  test("input refused now, what was refused this run by reason, and dropped output share one row", () => {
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
  });

  test("a reason this build does not know is shown as the daemon named it", () => {
    const rows = rowsOf({ ...status, pressure: { inputRefused: [{ reason: "holderAsleep", count: 1 }] } });
    expect(rows).toContain("pressure     input refused this run: holderAsleep 1");
  });

  test("the row is toned as a warning", () => {
    const colored = statusBlock({ ...status, pressure: { outputGaps: 1 } }, { ...WIDE, isColor: true }).find(
      (line) => plainText(line).includes("output dropped"),
    );
    expect(colored?.some((piece) => typeof piece !== "string" && piece.tone === "warn")).toBe(true);
  });
});

test("every section with its source, the last text set in under the rows, and no state of the agent claimed", () => {
  expect(rowsOf(status)).toEqual([
    "process      pid 7, running  [process]",
    "screen       9f2c  [screen]",
    "episode      none  [none]",
    "declaration  claude /w, model -, effort high  [declaration]",
    "last         [transcript]",
    "    line one",
    `    ${LONG_LINE}`,
  ]);
  const lines = statusBlock(status, { ...WIDE, width: NARROW_CELLS }).map(plainText);
  expect(lines[0]).toStartWith("╭─ b ─");
  expect(lines.every((line) => Bun.stringWidth(line) === NARROW_CELLS)).toBe(true);
  expect(lines.at(-2)).toEndWith("x… │");
  expect(lines.at(-LAST_TEXT_ROWS)).toStartWith("│     line one");
});

test("evidence overrides working in the panel without losing the legacy state or uncertainties in JSON", () => {
  const result = { ...status, activity: evidenced };
  expect(plainText(statusBlock(result, WIDE)[0] ?? [])).toStartWith("╭─ b · unknown ─");
  const rows = rowsOf(result);
  expect(rows.slice(0, 2)).toEqual([
    "activity     unknown  [process]",
    "evidence     Sleeping does not establish intent.",
  ]);
  expect(rows).toContain("uncertainty  Detached work may be unobserved.");
  expect(statusWire(result).activity).toMatchObject({
    state: "working",
    lastOutputAt: null,
    evidence: { ...evidenced.evidence, cpuDeltaTicks: null },
  });
});

test("unknown provenance preserves a declaration; absent data still distinguishes damage from absence", () => {
  expect(rowsOf({ ...status, declarationSource: "unknown" })).toContain(
    "declaration  claude /w, model -, effort high  [unknown]",
  );
  const launch = {
    argv: ["/usr/bin/claude", "--print"],
    isArgvCut: false,
    workDir: "/w",
    requester: "seat:lead-a",
    startedAt: 1_795_000_000_000,
  };
  const damaged: StatusResult = {
    ...status,
    work: "feature/staged-checks",
    launch,
    declaration: undefined,
    declarationSource: "damaged",
    activity: { state: "waiting", source: "profile", observedAt: OBSERVED_AT, lastOutputAt: undefined },
  };
  expect(rowsOf(damaged)).toContain("declaration  stored but cannot be read  [damaged]");
  const wire = statusWire(damaged);
  expect(Object.entries(wire).slice(-2)).toEqual([
    ["work", "feature/staged-checks"],
    ["launch", launch],
  ]);
  expect(wire).toMatchObject({ declaration: null, declarationSource: "damaged" });
  expect(wire.activity).toEqual({
    state: "waiting",
    source: "profile",
    observedAt: 3000,
    lastOutputAt: null,
  });
  expect(rowsOf({ ...status, declaration: undefined, declarationSource: "unknown" })).toContain(
    "declaration  unknown  [unknown]",
  );
  expect(rowsOf({ ...status, declaration: undefined, declarationSource: "none" })).toContain(
    "declaration  none  [none]",
  );
});

test("a process that ended says how", () => {
  const exited = { pid: 7, hasExited: true, exitCode: 3, signal: undefined };
  expect(rowsOf({ ...status, process: exited })).toContain("process      pid 7, exited 3  [process]");
  const signalled = { pid: 7, hasExited: true, exitCode: undefined, signal: "SIGKILL" };
  expect(rowsOf({ ...status, process: signalled })).toContain(
    "process      pid 7, ended by SIGKILL  [process]",
  );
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
      WIDE,
      { now: READ_AT },
    ).map(plainText);
    expect(aged.some((line) => line.includes(`started      14m ago, at ${clockText(startedAt)}`))).toBe(true);
    expect(aged.some((line) => line.includes("runs         not started yet"))).toBe(true);
    expect(aged.some((line) => line.includes("started by   unknown"))).toBe(true);
  });
});
