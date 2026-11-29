import { expect, test } from "bun:test";
import { ViewportMouseMapper } from "./viewport-input.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SPLIT_COORDINATE_BYTE = 5;
const MALFORMED_DIGITS = 80;
const LEGACY_RELEASE = ["\u001b[M#", "\u0084", '"'].join("");

function binaryBytes(text: string): Uint8Array {
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

const REPORTS = [
  {
    name: "SGR",
    mouseEncoding: "sgr",
    first: encoder.encode("\u001b[<0;2;"),
    rest: encoder.encode("3M"),
    full: encoder.encode("\u001b[<0;2;3M"),
    cropped: encoder.encode("\u001b[<0;52;33M"),
  },
  {
    name: "legacy",
    mouseEncoding: "legacy",
    first: binaryBytes('\u001b[M "'),
    rest: binaryBytes("#"),
    full: binaryBytes('\u001b[M "#'),
    cropped: binaryBytes("\u001b[M TA"),
  },
  {
    name: "UTF-8",
    mouseEncoding: "utf8",
    first: encoder.encode('\u001b[M è"').subarray(0, SPLIT_COORDINATE_BYTE),
    rest: encoder.encode('\u001b[M è"').subarray(SPLIT_COORDINATE_BYTE),
    full: encoder.encode('\u001b[M è"'),
    cropped: encoder.encode("\u001b[M Ě@"),
  },
] as const;

for (const report of REPORTS) {
  test(`local invalidation suppresses a split ${report.name} report through restoration and preserves keys`, () => {
    const mapper = new ViewportMouseMapper();
    mapper.update({ col: 50, row: 30, mouseEncoding: report.mouseEncoding });
    mapper.invalidateGeometry();
    expect(mapper.accept(report.first)).toHaveLength(0);
    mapper.completePaint({ col: 50, row: 30, mouseEncoding: report.mouseEncoding });
    mapper.restoreGeometry();
    expect(mapper.accept(report.rest)).toHaveLength(0);
    expect(decoder.decode(mapper.accept(encoder.encode("live")))).toBe("live");
    expect(mapper.accept(report.full)).toEqual(report.cropped);
  });

  test(`${report.name} rejects coordinates outside the painted rectangle before adding the crop origin`, () => {
    const mapper = new ViewportMouseMapper();
    const viewport = { col: 50, row: 30, mouseEncoding: report.mouseEncoding };
    mapper.update(viewport, { cols: 1, rows: 1 });
    expect(mapper.accept(report.full)).toHaveLength(0);
    mapper.update(viewport, { cols: 500, rows: 1 });
    expect(mapper.accept(report.full)).toHaveLength(0);
    mapper.update(viewport, { cols: 1, rows: 200 });
    expect(mapper.accept(report.full)).toHaveLength(0);
    expect(mapper.accept(report.first)).toHaveLength(0);
    mapper.update(viewport, { cols: 500, rows: 200 });
    expect(mapper.accept(report.rest)).toHaveLength(0);
    expect(mapper.accept(report.full)).toEqual(report.cropped);
    expect(decoder.decode(mapper.accept(encoder.encode("live")))).toBe("live");
  });

  test(`a split ${report.name} mouse report begun during paint stays suppressed after completion`, () => {
    const mapper = new ViewportMouseMapper();
    mapper.update({ col: 50, row: 30, mouseEncoding: report.mouseEncoding });
    mapper.beginPaint();
    expect(mapper.accept(report.first)).toHaveLength(0);
    mapper.completePaint({ col: 0, row: 0, mouseEncoding: report.mouseEncoding });
    expect(mapper.accept(report.rest)).toHaveLength(0);
    expect(mapper.accept(report.full)).toEqual(report.full);
    expect(decoder.decode(mapper.accept(encoder.encode("x")))).toBe("x");
  });

  for (const shouldCompletePaint of [false, true]) {
    test(`a ${report.name} mouse report begun before paint keeps its target with paint complete=${shouldCompletePaint}`, () => {
      const mapper = new ViewportMouseMapper();
      mapper.update({ col: 50, row: 30, mouseEncoding: report.mouseEncoding });
      expect(mapper.accept(report.first)).toHaveLength(0);
      mapper.beginPaint();
      if (shouldCompletePaint) {
        mapper.completePaint({ col: 0, row: 0, mouseEncoding: report.mouseEncoding });
      }
      expect(mapper.accept(report.rest)).toEqual(report.cropped);
      if (!shouldCompletePaint) {
        mapper.completePaint({ col: 0, row: 0, mouseEncoding: report.mouseEncoding });
      }
      expect(mapper.accept(report.full)).toEqual(report.full);
    });
  }
}

test("a click reaches the same canonical cell through differently sized crops, including a split report", () => {
  const small = new ViewportMouseMapper();
  const large = new ViewportMouseMapper();
  small.update({ col: 60, row: 30, mouseEncoding: "sgr" });
  large.update({ col: 0, row: 0, mouseEncoding: "sgr" });
  expect(small.accept(encoder.encode("\u001b[<0;2;"))).toHaveLength(0);
  // A newer paint must not retarget a report that already began against the old paint.
  small.update({ col: 10, row: 5, mouseEncoding: "sgr" });
  expect(decoder.decode(small.accept(encoder.encode("3M")))).toBe("\u001b[<0;62;33M");
  const uncropped = large.accept(encoder.encode("\u001b[<0;62;33M"));
  expect(decoder.decode(uncropped)).toBe("\u001b[<0;62;33M");
});

test("legacy and UTF-8 reports preserve buttons, releases and non-ASCII coordinate bytes", () => {
  const mapper = new ViewportMouseMapper();
  mapper.update({ col: 100, row: 30, mouseEncoding: "legacy" });
  expect(mapper.accept(binaryBytes(LEGACY_RELEASE))).toEqual(binaryBytes("\u001b[M#è@"));
  mapper.update({ col: 900, row: 70, mouseEncoding: "utf8" });
  const report = encoder.encode('\u001b[M è"');
  expect(mapper.accept(report.subarray(0, SPLIT_COORDINATE_BYTE))).toHaveLength(0);
  expect(decoder.decode(mapper.accept(report.subarray(SPLIT_COORDINATE_BYTE)))).toBe("\u001b[M Ѭh");
});

test("unrepresentable legacy targets are dropped without wrapping onto another application cell", () => {
  const mapper = new ViewportMouseMapper();
  mapper.update({ col: 222, row: 0, mouseEncoding: "legacy" });
  expect(mapper.accept(binaryBytes('\u001b[M "!'))).toHaveLength(0);
  expect(decoder.decode(mapper.accept(encoder.encode("x")))).toBe("x");
});

test("literal flushes preserve recognition of delayed opening and closing paste delimiters", () => {
  const mapper = new ViewportMouseMapper();
  mapper.update({ col: 50, row: 30, mouseEncoding: "sgr" });
  const opening = mapper.accept(encoder.encode("\u001b[20"));
  const releasedOpening = mapper.flush();
  const body = mapper.accept(encoder.encode("0~\u001b[<0;2;3M\u001b[20"));
  const releasedClosing = mapper.flush();
  const tail = mapper.accept(encoder.encode("1~\u001b[<0;2;3M"));
  const text = [opening, releasedOpening, body, releasedClosing, tail]
    .map((part) => decoder.decode(part))
    .join("");
  expect(text).toBe(["\u001b[200~", "\u001b[<0;2;3M", "\u001b[201~", "\u001b[<0;52;33M"].join(""));
});

test("an Escape released before the rest of a mouse report does not lose its crop association", () => {
  const mapper = new ViewportMouseMapper();
  mapper.update({ col: 50, row: 30, mouseEncoding: "sgr" });
  expect(mapper.accept(encoder.encode("\u001b"))).toHaveLength(0);
  const prefix = mapper.flush();
  mapper.update({ col: 0, row: 0, mouseEncoding: "sgr" });
  const suffix = mapper.accept(encoder.encode("[<0;2;3M"));
  expect(decoder.decode(prefix) + decoder.decode(suffix)).toBe("\u001b[<0;52;33M");
});

test("a legacy-reporting viewer can control an application that requests UTF-8 mouse encoding", () => {
  const mapper = new ViewportMouseMapper();
  mapper.update({ col: 50, row: 30, mouseEncoding: "utf8" });
  const localReport = ["\u001b[M ", "Ê", "\u0098"].join("");
  const result = mapper.accept(binaryBytes(localReport), { sourceMouseEncoding: "legacy" });
  expect(decoder.decode(result)).toBe("\u001b[M ü¶");
});

test("paste contents, keyboard escapes and Unicode remain literal", () => {
  const mapper = new ViewportMouseMapper();
  mapper.update({ col: 20, row: 30, mouseEncoding: "sgr" }, { cols: 1, rows: 1 });
  const text = ["é", "\u001bOA", "\u001b[200~", "\u001b[<0;1;2M", "\u001b[201~"].join("");
  expect(decoder.decode(mapper.accept(encoder.encode(text)))).toBe(text);
  expect(mapper.accept(encoder.encode("\u001b"))).toHaveLength(0);
  expect(decoder.decode(mapper.flush())).toBe("\u001b");
});

test("malformed reports stay bounded and a daemon without paint metadata leaves input untouched", () => {
  const mapper = new ViewportMouseMapper();
  const report = encoder.encode("\u001b[<0;1;2M");
  expect(mapper.accept(report)).toEqual(report);
  mapper.update({ col: 0, row: 0, mouseEncoding: "sgr" });
  const malformed = encoder.encode(`\u001b[<${"1".repeat(MALFORMED_DIGITS)}x`);
  expect(mapper.accept(malformed)).toEqual(malformed);
  expect(mapper.hasPending).toBe(false);
});
