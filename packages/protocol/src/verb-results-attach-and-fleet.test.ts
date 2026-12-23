import { describe, expect, test } from "bun:test";
import { accepts, refusal, requiredFieldViolations } from "./_verb-result-rows.ts";
import {
  readDeclareResult,
  readRecoverResult,
  readStartResult,
  readUndeclareResult,
} from "./verb-results-lifecycle.ts";
import { readAttachAck, readSubscribeAck } from "./verb-results-streams.ts";

/** A seat token is 64 characters. */
const TOKEN_LENGTH = 64;
/** A warning that is not a string, which the reader refuses. */
const A_NON_STRING = 7;

test("attach learns the canonical grid when present and defaults each absent axis to its viewport", () => {
  const seat = "builder-a";
  const ack = { attached: true, seat, writeEnc: ["latin1", "rot13", "base64"], future: true };
  const common = { isAttached: true, seat, writeEncodings: ["latin1", "base64"] };
  const grid = { cols: 80, rows: 24 };
  expect<unknown>(readAttachAck(ack)).toEqual(accepts(common));
  const canonical = { cols: 120, rows: 40 };
  for (const canonicalCols of [grid.cols, canonical.cols]) {
    for (const canonicalRows of [grid.rows, canonical.rows]) {
      const viewport = {
        ...grid,
        crop: "top",
        ...(canonicalCols !== grid.cols && { canonicalCols }),
        ...(canonicalRows !== grid.rows && { canonicalRows }),
      };
      expect<unknown>(readAttachAck({ ...ack, viewport })).toEqual(
        accepts({ ...common, viewport: { ...grid, canonicalCols, canonicalRows } }),
      );
    }
  }
});

test("a stream acknowledgement must name its seat and confirm the requested mode, not the other one", () => {
  const seat = "builder-a";
  const attached = { seat, attached: true };
  const subscribed = { seat, subscribed: true };
  expect(requiredFieldViolations(readAttachAck, attached)).toEqual([]);
  expect(requiredFieldViolations(readSubscribeAck, subscribed)).toEqual([]);
  expect<unknown>(readAttachAck(subscribed)).toEqual(refusal("reply has no attached"));
  expect<unknown>(readSubscribeAck(attached)).toEqual(refusal("reply has no subscribed"));
  expect<unknown>(readSubscribeAck({ ...subscribed, future: true })).toEqual(
    accepts({ isSubscribed: true, seat }),
  );
});

describe("declare and undeclare", () => {
  test("creation, update and removal require the seat plus their own disposition", () => {
    const seat = "builder-a";
    expect(requiredFieldViolations(readDeclareResult, { seat, updated: false })).toEqual([]);
    expect(requiredFieldViolations(readUndeclareResult, { seat, removed: true })).toEqual([]);
    expect<unknown>(readDeclareResult(null)).toEqual(refusal("reply result is not an object"));
    for (const updated of [true, false]) {
      const row = { seat, updated, removed: !updated, future: true };
      expect<unknown>(readDeclareResult(row)).toEqual(accepts({ seat, isUpdated: updated }));
      expect<unknown>(readUndeclareResult(row)).toEqual(accepts({ seat, isRemoved: !updated }));
    }
  });
});

describe("start, resume and restart", () => {
  const spawned = { seat: "builder-a", pid: 4242, token: "a".repeat(TOKEN_LENGTH) };
  const started = { ...spawned, wakeSent: true, warnings: ["first", "second"] };

  test("the launch identity and ordered string warnings are required, and only new fields extend the reply", () => {
    expect<unknown>(readStartResult({ ...started, probeId: "p-1" })).toEqual(
      accepts({
        ...spawned,
        extensionFields: [["probeId", "p-1"]],
        isWakeSent: true,
        warnings: ["first", "second"],
      }),
    );

    expect(requiredFieldViolations(readStartResult, started)).toEqual([]);
    expect<unknown>(readStartResult({ ...started, warnings: ["fine", A_NON_STRING] })).toEqual(
      refusal("reply warnings holds a non-string"),
    );
  });
});

describe("recover", () => {
  const success = { seat: "builder-a", pid: 10, wakeSent: true };
  const failure = { seat: "builder-b", reason: "provider untrusted" };

  test("both result lists and every row are required, even after a valid unwoken seat", () => {
    expect<unknown>(
      readRecoverResult({
        recovered: [
          { ...success, attempts: 2, warnings: ["sessionNotRecordedWarning"] },
          { seat: "prompt", pid: 11, wakeSent: false },
        ],
        failed: [{ ...failure, code: "X" }],
        future: true,
      }),
    ).toEqual(
      accepts({
        recovered: [
          { seat: "builder-a", pid: 10, isWakeSent: true, warnings: ["sessionNotRecordedWarning"] },
          { seat: "prompt", pid: 11, isWakeSent: false },
        ],
        failed: [failure],
      }),
    );

    expect<unknown>(readRecoverResult({ recovered: [{ ...success, warnings: [1] }], failed: [] })).toEqual(
      refusal("reply warnings holds a non-string"),
    );
    expect(requiredFieldViolations(readRecoverResult, { recovered: [], failed: [] })).toEqual([]);
    expect(
      requiredFieldViolations(
        (row) => readRecoverResult({ recovered: [{ ...success, wakeSent: false }, row], failed: [failure] }),
        success,
      ),
    ).toEqual([]);
    expect(
      requiredFieldViolations(
        (row) => readRecoverResult({ recovered: [success], failed: [failure, row] }),
        failure,
      ),
    ).toEqual([]);
  });
});
