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
    full: encoder.encode("\u001b[<0;2;3M"),
    cropped: encoder.encode("\u001b[<0;52;33M"),
  },
  {
    name: "legacy",
    mouseEncoding: "legacy",
    full: binaryBytes('\u001b[M "#'),
    cropped: binaryBytes("\u001b[M TA"),
  },
  {
    name: "UTF-8",
    mouseEncoding: "utf8",
    full: encoder.encode('\u001b[M è"'),
    cropped: encoder.encode("\u001b[M Ě@"),
  },
] as const;

test("encoding changes between paints never reinterpret an earlier report at any split", () => {
  const mapper = new ViewportMouseMapper();
  for (const report of REPORTS) {
    const original = { col: 50, row: 30, mouseEncoding: report.mouseEncoding };
    const next = { ...original, col: 0, row: 0 };
    for (let cut = 1; cut < report.full.length; cut += 1) {
      const first = report.full.subarray(0, cut);
      const rest = report.full.subarray(cut);
      mapper.update(original, { cols: 500, rows: 1 });
      expect(mapper.accept(report.full)).toHaveLength(0);
      mapper.update(original, { cols: 1, rows: 200 });
      expect(mapper.accept(first)).toHaveLength(0);
      mapper.update(original, { cols: 500, rows: 200 });
      expect(mapper.accept(rest), `clipped column, cut ${cut}`).toHaveLength(0);
      expect(mapper.accept(report.full)).toEqual(report.cropped);
      mapper.update(original);
      expect(mapper.accept(first)).toHaveLength(0);
      mapper.beginPaint();
      expect(mapper.accept(rest), `before paint, cut ${cut}`).toEqual(report.cropped);
      expect(mapper.accept(first)).toHaveLength(0);
      mapper.completePaint(next);
      expect(mapper.accept(rest), `during paint, cut ${cut}`).toHaveLength(0);
      expect(mapper.accept(report.full)).toEqual(report.full);
      expect(mapper.accept(first)).toHaveLength(0);
      mapper.beginPaint();
      mapper.completePaint(original);
      expect(mapper.accept(rest), `across paint, cut ${cut}`).toEqual(report.full);
      mapper.invalidateGeometry();
      expect(mapper.accept(first)).toHaveLength(0);
      mapper.completePaint(original);
      mapper.restoreGeometry();
      expect(mapper.accept(rest), `invalid geometry, cut ${cut}`).toHaveLength(0);
      expect(decoder.decode(mapper.accept(encoder.encode("live")))).toBe("live");
      expect(mapper.accept(report.full), report.name).toEqual(report.cropped);
      expect(mapper.hasPending).toBe(false);
    }
  }
});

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

test("legacy overflow drops one report without corrupting the next release or UTF-8 coordinate", () => {
  const mapper = new ViewportMouseMapper();
  mapper.update({ col: 222, row: 0, mouseEncoding: "legacy" });
  expect(mapper.accept(binaryBytes('\u001b[M "!'))).toHaveLength(0);
  expect(decoder.decode(mapper.accept(encoder.encode("x")))).toBe("x");
  mapper.update({ col: 100, row: 30, mouseEncoding: "legacy" });
  expect(mapper.accept(binaryBytes(LEGACY_RELEASE))).toEqual(binaryBytes("\u001b[M#è@"));
  mapper.update({ col: 900, row: 70, mouseEncoding: "utf8" });
  const report = encoder.encode('\u001b[M è"');
  expect(mapper.accept(report.subarray(0, SPLIT_COORDINATE_BYTE))).toHaveLength(0);
  expect(decoder.decode(mapper.accept(report.subarray(SPLIT_COORDINATE_BYTE)))).toBe("\u001b[M Ѭh");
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
