import { describe, expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-result-rows.ts";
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
test("zero pressure is absent; nonzero reasons retain their names, counts and order", () => {
  const quiet = { inputRefused: { holderLost: 0 }, outputGaps: 0 };
  expect<unknown>(readStatusResult(quietStatus)).toEqual(accepts(readQuiet));
  expect<unknown>(readStatusResult({ ...quietStatus, pressure: quiet })).toEqual(accepts(readQuiet));
  const pressure = {
    inputBlocked: "holderAsleep",
    inputRefused: { holderAsleep: 3, holderLost: 1 },
    outputGaps: 2,
  };
  expect<unknown>(readStatusResult({ ...quietStatus, pressure })).toEqual(
    accepts({
      ...readQuiet,
      pressure: {
        ...pressure,
        inputRefused: [
          { reason: "holderAsleep", count: 3 },
          { reason: "holderLost", count: 1 },
        ],
      },
    }),
  );
  expect<unknown>(readStatusResult({ ...quietStatus, pressure: { outputGaps: 1 } })).toEqual(
    accepts({ ...readQuiet, pressure: { outputGaps: 1 } }),
  );
});

test("malformed pressure is a refusal, not a quiet seat", () => {
  const check = (pressure: Parameters<typeof readStatusResult>[0]): unknown =>
    readStatusResult({ ...quietStatus, pressure });
  expect(check("high")).toEqual(refusal("pressure must be an object"));
  for (const inputBlocked of [true, ""]) {
    expect(check({ inputBlocked })).toEqual(refusal("pressure.inputBlocked must be a refusal reason"));
  }
  expect(check({ inputRefused: ["holderLost"] })).toEqual(
    refusal("pressure.inputRefused must be an object of counts"),
  );
  for (const count of [NEGATIVE, FRACTION, "3", false, null]) {
    expect(check({ inputRefused: { holderBacklogged: count } })).toEqual(
      refusal("pressure.inputRefused.holderBacklogged must be a count"),
    );
  }
  expect(check({ outputGaps: null })).toEqual(accepts(readQuiet));
  for (const count of [NEGATIVE, FRACTION, "1", false]) {
    expect(check({ outputGaps: count })).toEqual(refusal("pressure.outputGaps must be a count"));
  }
});

describe("writing a status's pressure", () => {
  test("only positive counts are written, even for a reason named like a prototype key", () => {
    expect(
      statusPressureFields({
        inputRefused: [
          { reason: "holderUnreachable", count: 2 },
          { reason: "holderLost", count: 0 },
        ],
        outputGaps: 0,
      }),
    ).toEqual({ pressure: { inputRefused: { holderUnreachable: 2 } } });
    expect(statusPressureFields(undefined)).toEqual({});
    expect(statusPressureFields({ inputRefused: [], outputGaps: 0 })).toEqual({});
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
