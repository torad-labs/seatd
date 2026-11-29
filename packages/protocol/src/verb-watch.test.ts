import { expect, test } from "bun:test";
import { helloCapabilities, PORT_CAPABILITIES } from "./capabilities.ts";
import { guardFrame } from "./frame-guard.ts";
import { WATCH_CAPABILITY } from "./verb-watch.ts";
import { isVerbName, VERB_CAPABILITIES, verbSpecOf } from "./verbs.ts";

test("watch and watchResize are discoverable without changing existing protocol capabilities", () => {
  const capabilities = helloCapabilities(VERB_CAPABILITIES);
  expect(capabilities.slice(0, PORT_CAPABILITIES.length)).toEqual([...PORT_CAPABILITIES]);
  expect(capabilities[PORT_CAPABILITIES.length + 2]).toBe(WATCH_CAPABILITY);
  for (const verb of ["watch", "watchResize"] as const) {
    expect(verbSpecOf(verb)).toMatchObject({ verbClass: "selfOnly", targetArgument: "seat" });
    const frame = { verb, args: { seat: "builder-a" } };
    expect(guardFrame(frame).ok).toBe(true);
    // An older daemon's registry still rejects each as an ordinary unknown verb.
    expect(
      guardFrame(frame, (name) => isVerbName(name) && name !== "watch" && name !== "watchResize"),
    ).toEqual({
      ok: false,
      error: "unknownVerb",
    });
  }
});

test("watch keeps attach's tolerant shape and acknowledgement", () => {
  const args = { seat: "builder-a", viewport: { cols: 100, rows: 30 }, future: true };
  expect(verbSpecOf("watch").parseArguments(args)).toEqual(verbSpecOf("attach").parseArguments(args));
  expect(verbSpecOf("watch").parseArguments(undefined)).toEqual({
    ok: false,
    error: { code: "MALFORMED", reason: "watch requires seat arg" },
  });
  const ack = {
    attached: true,
    seat: "builder-a",
    writeEnc: ["latin1", "base64"],
    viewport: { cols: 100, rows: 30, canonicalCols: 80, canonicalRows: 24 },
  };
  expect(verbSpecOf("watch").readResult(ack)).toEqual(verbSpecOf("attach").readResult(ack));
});

test("watchResize always parses a viewport request, even with no flag or viewport false", () => {
  const args = { seat: "builder-a", cols: 150, rows: 40 };
  const expected = { ok: true, value: { seat: "builder-a", grid: { cols: 150, rows: 40 } } } as const;
  expect(verbSpecOf("watchResize").parseArguments(args)).toEqual(expected);
  for (const viewport of [false, true, "future"] as const) {
    const parsed = verbSpecOf("watchResize").parseArguments({ ...args, viewport });
    expect(parsed).toEqual(expected);
  }
  const ack = { viewport: true, cols: 150, rows: 40 };
  expect(verbSpecOf("watchResize").readResult(ack)).toEqual(verbSpecOf("resize").readResult(ack));
});
