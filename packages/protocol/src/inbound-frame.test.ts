import { expect, test } from "bun:test";
import { readInboundFrame } from "./inbound-frame.ts";

function event(value: unknown): unknown {
  return { ok: true, value: { kind: "event", event: value } };
}

function response(value: unknown): unknown {
  return { ok: true, value: { kind: "response", response: value } };
}

function refusal(reason: string): unknown {
  return { ok: false, error: { code: "MALFORMED", reason } };
}

const seat = "builder-a";
const exit = { type: "event", event: "exit", seat } as const;

test("viewport metadata must be valid on its own; bad coordinates never swallow output", () => {
  const paint = { type: "event", event: "output", seat, data: "paint", viewportPaint: "complete" };
  const output = { kind: "output", seat, chunk: "paint", viewportPaint: "complete" };
  const origin = { col: 0, row: 100_000, mouseEncoding: "sgr" };
  expect<unknown>(readInboundFrame({ ...paint, viewportInput: origin })).toEqual(
    event({ ...output, viewportInput: origin }),
  );
  for (const viewportInput of [
    { ...origin, col: -1 },
    { ...origin, row: 100_001 },
    { ...origin, col: "0" },
    { ...origin, mouseEncoding: "future" },
  ]) {
    expect<unknown>(readInboundFrame({ ...paint, viewportInput })).toEqual(event(output));
  }
});

test("only the event marker diverts a result from the oldest pending request", () => {
  const result = { killed: true };
  expect<unknown>(readInboundFrame({ type: "output", ok: true, result, serverTime: 5 })).toEqual(
    response({ ok: true, result }),
  );
  expect<unknown>(readInboundFrame({ ok: true })).toEqual(response({ ok: true, result: null }));
  expect<unknown>(readInboundFrame({ ...exit, ok: true, result })).toEqual(event({ kind: "exit", seat }));
});

test("an unknown error code retains its reason but a non-string is malformed", () => {
  expect<unknown>(readInboundFrame({ ok: false, error: "MALFORMED" })).toEqual(
    response({ ok: false, error: "MALFORMED", reason: "" }),
  );
  expect<unknown>(
    readInboundFrame({ ok: false, error: "RATE_LIMITED", reason: "slow down", retryAfterMs: 500 }),
  ).toEqual(response({ ok: false, error: "unknown", reason: "slow down" }));
  expect<unknown>(readInboundFrame({ ok: false, error: 408 })).toEqual(
    refusal("error frame carries no error code"),
  );
});

test("an attach exit keeps either or both numeric fields, including zero", () => {
  for (const numbers of [{ exitCode: 0, signal: 0 }, { exitCode: 0 }, { signal: 9 }]) {
    expect<unknown>(readInboundFrame({ ...exit, ...numbers })).toEqual(
      event({ kind: "exit", seat, ...numbers }),
    );
  }
});

test("detailed exits retain omitted labels and distinguish explicit nulls from missing fields", () => {
  const details = {
    end: "natural",
    pid: 41_522,
    labels: { run: "nightly" },
    omittedLabels: ["episodeLabel"],
  };
  expect<unknown>(readInboundFrame({ ...exit, ...details })).toEqual(
    event({ kind: "exit", seat, ...details }),
  );
  const empty = { end: null, pid: null, labels: {} };
  expect<unknown>(readInboundFrame({ ...exit, ...empty })).toEqual(event({ kind: "exit", seat, ...empty }));
  expect<unknown>(readInboundFrame({ ...exit, end: null, labels: {} })).toEqual(
    refusal("detailed exit has no pid"),
  );
  expect<unknown>(readInboundFrame({ ...exit, ...empty, end: 3 })).toEqual(
    refusal("detailed exit has no end"),
  );
});

test("both the label map and the omitted list require strings throughout", () => {
  const ended = { ...exit, end: "killed", pid: 7 };
  const invalid = refusal("detailed exit labels are not an object of strings");
  expect<unknown>(readInboundFrame(ended)).toEqual(invalid);
  expect<unknown>(readInboundFrame({ ...ended, labels: { seed: 7 } })).toEqual(invalid);
  expect<unknown>(readInboundFrame({ ...ended, labels: {}, omittedLabels: ["seed", false] })).toEqual(
    refusal("detailed exit omittedLabels is not an array of strings"),
  );
});

test("a future event needs a name and a seat like any recognized event", () => {
  expect<unknown>(readInboundFrame({ type: "event", event: "new", seat })).toEqual(
    event({ kind: "unrecognized", eventName: "new", seat }),
  );
  expect<unknown>(readInboundFrame({ type: "event", event: "output" })).toEqual(
    refusal("event frame has no seat"),
  );
  expect<unknown>(readInboundFrame({ type: "event", seat })).toEqual(
    refusal("event frame has no event kind"),
  );
});

test("non-objects and unmarked objects have distinct frame errors", () => {
  expect<unknown>(readInboundFrame(null)).toEqual(refusal("frame is not an object"));
  expect<unknown>(readInboundFrame([])).toEqual(refusal("frame is not an object"));
  expect<unknown>(readInboundFrame({ verb: "write" })).toEqual(
    refusal("frame is neither a reply nor an event"),
  );
});
