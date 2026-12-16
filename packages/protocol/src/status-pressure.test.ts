import { describe, expect, test } from "bun:test";
import { accepts, type Row, refusal, runRows } from "./_verb-result-rows.ts";
import { statusPressureFields } from "./status-pressure.ts";
import { readStatusResult } from "./verb-results-status.ts";

/*
 * The `pressure` section of a `status` reply, read through the status reader a client uses and written as the daemon
 * and `--json` write it: present only when something in it is set, every member optional, and a malformed member
 * refused rather than read as a quiet seat.
 */

const quietStatus = {
  seat: "builder-a",
  process: { pid: 1234, hasExited: false, exitCode: null, signal: null },
  processSource: "process",
  screen: { hash: "9f2c" },
  screenSource: "screen",
  episode: null,
  episodeSource: "none",
  declaration: null,
  declarationSource: "none",
  lastAssistant: { text: "ready>", source: "screen" },
};
const readQuiet = {
  seat: "builder-a",
  process: { pid: 1234, hasExited: false, exitCode: undefined, signal: undefined },
  processSource: "process",
  screen: { hash: "9f2c" },
  screenSource: "screen",
  episode: undefined,
  episodeSource: "none",
  declaration: undefined,
  declarationSource: "none",
  lastAssistant: { text: "ready>", source: "screen" },
};

/** Numbers a reader refuses as a count: below zero, or between whole numbers. */
const NEGATIVE = -1;
const FRACTION = 1.5;
const HALF = 0.5;

const rows: readonly Row[] = [
  {
    name: "a reply without pressure, from a quiet seat or a daemon that predates it, reads as no pressure",
    result: quietStatus,
    expected: accepts(readQuiet),
  },
  {
    name: "every member is read, the refusals in the daemon's order",
    result: {
      ...quietStatus,
      pressure: {
        inputBlocked: "holderBacklogged",
        inputRefused: { holderBacklogged: 3, holderLost: 1 },
        outputGaps: 2,
      },
    },
    expected: accepts({
      ...readQuiet,
      pressure: {
        inputBlocked: "holderBacklogged",
        inputRefused: [
          { reason: "holderBacklogged", count: 3 },
          { reason: "holderLost", count: 1 },
        ],
        outputGaps: 2,
      },
    }),
  },
  {
    name: "a reason this build does not know is kept as the daemon named it",
    result: { ...quietStatus, pressure: { inputBlocked: "holderAsleep", inputRefused: { holderAsleep: 1 } } },
    expected: accepts({
      ...readQuiet,
      pressure: { inputBlocked: "holderAsleep", inputRefused: [{ reason: "holderAsleep", count: 1 }] },
    }),
  },
  {
    name: "a member alone is read alone",
    result: { ...quietStatus, pressure: { outputGaps: 1 } },
    expected: accepts({ ...readQuiet, pressure: { outputGaps: 1 } }),
  },
  {
    name: "a section whose members are all zero or empty reads as no pressure",
    result: { ...quietStatus, pressure: { inputRefused: { holderLost: 0 }, outputGaps: 0 } },
    expected: accepts(readQuiet),
  },
  {
    name: "a pressure that is not an object is refused",
    result: { ...quietStatus, pressure: "high" },
    expected: refusal("pressure must be an object"),
  },
  {
    name: "an inputBlocked that is not a reason is refused",
    result: { ...quietStatus, pressure: { inputBlocked: true } },
    expected: refusal("pressure.inputBlocked must be a refusal reason"),
  },
  {
    name: "an empty inputBlocked is refused",
    result: { ...quietStatus, pressure: { inputBlocked: "" } },
    expected: refusal("pressure.inputBlocked must be a refusal reason"),
  },
  {
    name: "inputRefused that is not an object of counts is refused",
    result: { ...quietStatus, pressure: { inputRefused: ["holderBacklogged"] } },
    expected: refusal("pressure.inputRefused must be an object of counts"),
  },
  ...[NEGATIVE, FRACTION, "3", null].map((count) => ({
    name: `a refusal count of ${JSON.stringify(count)} is refused`,
    result: { ...quietStatus, pressure: { inputRefused: { holderBacklogged: count } } },
    expected: refusal("pressure.inputRefused.holderBacklogged must be a count"),
  })),
  ...[NEGATIVE, HALF, "1", false].map((gaps) => ({
    name: `outputGaps of ${JSON.stringify(gaps)} is refused`,
    result: { ...quietStatus, pressure: { outputGaps: gaps } },
    expected: refusal("pressure.outputGaps must be a count"),
  })),
];

describe("reading a status's pressure", () => {
  runRows(readStatusResult, rows);
});

describe("writing a status's pressure", () => {
  test("only the members that say something are written, the refusals as an object of counts", () => {
    expect(
      statusPressureFields({
        inputRefused: [
          { reason: "holderUnreachable", count: 2 },
          { reason: "holderLost", count: 0 },
        ],
        outputGaps: 0,
      }),
    ).toEqual({ pressure: { inputRefused: { holderUnreachable: 2 } } });
  });

  test("a quiet seat's reply gains no field at all", () => {
    expect(statusPressureFields(undefined)).toEqual({});
    expect(statusPressureFields({ inputRefused: [], outputGaps: 0 })).toEqual({});
  });

  test("a reason that is a property name of every object stays a key of its own", () => {
    const written = statusPressureFields({ inputRefused: [{ reason: "__proto__", count: 1 }] });
    expect(JSON.stringify(written)).toBe('{"pressure":{"inputRefused":{"__proto__":1}}}');
  });

  test("what is written reads back as it was", () => {
    const pressure = {
      inputBlocked: "holderDetached",
      inputRefused: [{ reason: "holderDetached", count: 4 }],
      outputGaps: 1,
    };
    const read = readStatusResult({ ...quietStatus, ...statusPressureFields(pressure) });
    expect<unknown>(read).toEqual(accepts({ ...readQuiet, pressure }));
  });
});
