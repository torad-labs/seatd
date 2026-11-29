import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  expectedLinesOf,
  FEATURE,
  filesReportedBy,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

/**
 * The rule `bun run check` holds on real I/O in a unit test, run the way it runs the rules over a tree this
 * test writes under /tmp: a `*.test.ts` that calls Bun's I/O is reported, and an integration or an end to end
 * test, which may, is not.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const TRUE_COMMAND = '["true"]';
const UNIT = `${FEATURE}/widget.service.test.ts`;
const INTEGRATION = `${FEATURE}/widget.adapter.integration.test.ts`;
const END_TO_END = "apps/feature-daemon/e2e/widget.e2e.test.ts";

/** Calls to Bun's I/O, and a fake kept for a test: the first five are reported. */
const CALLS: readonly SourceLine[] = [
  { code: `await Bun.spawn(${TRUE_COMMAND}).exited;`, reports: 1 },
  { code: 'await Bun.write("/tmp/x", "x");', reports: 1 },
  { code: "await Bun.$`true`;", reports: 1 },
  { code: "const terminal = new Bun.Terminal({ cols: 80, rows: 24 });", reports: 1 },
  { code: "await Bun.stdin.text();", reports: 1 },
  { code: "const original = Bun.listen;" }, // a read, kept for a fake
  { code: "Bun.listen = original;" },
];

/** An I/O function taken as a value, however it is spelled: every line is reported. */
const ESCAPES: readonly SourceLine[] = [
  { code: "const launch = Bun.spawn;", reports: 1 }, // an alias, then launch(["true"])
  { code: "const { spawn } = Bun;", reports: 1 },
  { code: "run(Bun.write);", reports: 1 },
  { code: "const out = Bun.stdout;", reports: 1 },
  { code: "const { write } = Bun.stdout;", reports: 1 },
  { code: "const saved = Bun.file;", reports: 1 }, // saved, and never put back
  { code: "const kept = (Bun.stdout as unknown as { write: unknown }).write;", reports: 1 }, // saved, and never put back
  { code: `Bun["spawn"](${TRUE_COMMAND});`, reports: 1 },
];

const FAKE: readonly SourceLine[] = [
  { code: "let original: typeof Bun.listen;" },
  { code: "original = Bun.listen;" },
  { code: "Bun.listen = (() => ({})) as typeof Bun.listen;" },
  { code: "Bun.listen = original;" },
  { code: "const write = (Bun.stdout as unknown as { write: unknown }).write;" },
  { code: "(Bun.stdout as unknown as { write: unknown }).write = () => undefined;" },
  { code: "(Bun.stdout as unknown as { write: unknown }).write = write;" },
];

const SAVED_THEN_USED: readonly SourceLine[] = [
  { code: "const launch = Bun.spawn;", reports: 1 }, // reported here, though the use is two lines down
  { code: "Bun.spawn = launch;" },
  { code: `await launch(${TRUE_COMMAND}).exited;` },
];

const SAVED_THEN_STORED: readonly SourceLine[] = [
  { code: "const listen = Bun.listen;", reports: 1 }, // reported here, since the shorthand below stores it
  { code: "const ports = { listen };" },
  { code: "Bun.listen = listen;" },
];

describe("real I/O in a unit test", () => {
  test("a *.test.ts that calls Bun's I/O is refused, and putting a fake in Bun's place is not", async () => {
    const io = sourceOf(CALLS);
    const findings = await astGrepFindings({ [UNIT]: io, [INTEGRATION]: io, [END_TO_END]: io });

    expect(filesReportedBy(findings, ["unit-test-real-io"])).toEqual([UNIT]);
    expect(linesReportedBy(findings, { ruleId: "unit-test-real-io", file: UNIT })).toEqual(
      expectedLinesOf(CALLS),
    );
  });

  test("an I/O function taken as a value is refused as a call is, however it is spelled", async () => {
    const escaped = sourceOf(ESCAPES);
    const findings = await astGrepFindings({
      [UNIT]: escaped,
      [INTEGRATION]: escaped,
      [END_TO_END]: escaped,
    });

    expect(filesReportedBy(findings, ["unit-test-real-io"])).toEqual([UNIT]);
    expect(linesReportedBy(findings, { ruleId: "unit-test-real-io", file: UNIT })).toEqual(
      expectedLinesOf(ESCAPES),
    );
  });

  test("a fake may replace an I/O function, or save it and put it back, and a saved copy used otherwise is refused", async () => {
    const faked = `${FEATURE}/widget.service.test.ts`;
    const used = `${FEATURE}/gadget.service.test.ts`;
    const stored = `${FEATURE}/gizmo.service.test.ts`;
    const findings = await astGrepFindings({
      [faked]: sourceOf(FAKE),
      [used]: sourceOf(SAVED_THEN_USED),
      [stored]: sourceOf(SAVED_THEN_STORED),
    });

    expect(filesReportedBy(findings, ["unit-test-real-io"])).toEqual([used, stored].toSorted());
    expect(linesReportedBy(findings, { ruleId: "unit-test-real-io", file: used })).toEqual(
      expectedLinesOf(SAVED_THEN_USED),
    );
    expect(linesReportedBy(findings, { ruleId: "unit-test-real-io", file: stored })).toEqual(
      expectedLinesOf(SAVED_THEN_STORED),
    );
  });
});
