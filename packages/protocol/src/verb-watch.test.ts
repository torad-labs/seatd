import { expect, test } from "bun:test";
import { verbSpecOf } from "./verbs.ts";

test("watch mirrors attach and resize acknowledgments but fixes resizing to the viewer grid", () => {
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
  const resize = { seat: "builder-a", cols: 150, rows: 40 };
  const expected = { ok: true, value: { seat: "builder-a", grid: { cols: 150, rows: 40 } } } as const;
  expect(verbSpecOf("watchResize").parseArguments(resize)).toEqual(expected);
  for (const viewport of [false, true, "future"] as const) {
    const parsed = verbSpecOf("watchResize").parseArguments({ ...resize, viewport });
    expect(parsed).toEqual(expected);
  }
  const resized = { viewport: true, cols: 150, rows: 40 };
  expect(verbSpecOf("watchResize").readResult(resized)).toEqual(verbSpecOf("resize").readResult(resized));
});
