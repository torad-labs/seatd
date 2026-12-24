import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  expectedLinesOf,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

/*
 * launcher-capture-time-from-its-timer: the capture of a dead child's output, its patience and the observation that
 * stamps its events take time from the PipeTimer they are given. Every form that waits or reads the real clock is
 * refused in those three files, and the timer port's own after and now are not.
 */

const RULE = "launcher-capture-time-from-its-timer";
const HELD = [
  "apps/pipe/src/pipe/pipe-child-capture.adapter.ts",
  "apps/pipe/src/pipe/pipe-exit-patience.service.ts",
  "apps/pipe/src/pipe/pipe-observation.adapter.ts",
];
const SHARED = "apps/pipe/src/pipe/pipe-stream-drain.service.ts";

const CASES: readonly SourceLine[] = [
  { code: "const cut = setTimeout(() => undefined, 500);", reports: 1 },
  { code: "const poll = setInterval(() => undefined, 500);", reports: 1 },
  { code: "setImmediate(() => undefined);", reports: 1 },
  { code: "const viaGlobal = globalThis.setTimeout(() => undefined, 500);", reports: 1 },
  { code: "type Handle = ReturnType<typeof setTimeout>;", reports: 1 },
  { code: "await Bun.sleep(500);", reports: 1 },
  { code: "Bun.sleepSync(500);", reports: 1 },
  { code: "const started = Bun.nanoseconds();", reports: 1 },
  { code: "const stamp = Date.now();", reports: 1 },
  { code: "const elapsed = performance.now();", reports: 1 },
  { code: "const today = new Date();", reports: 1 },
  // The timer port the capture is given, and a date that reads nothing of the clock.
  { code: "const cancel = run.timer.after(500, () => undefined);" },
  { code: "const at = timer.now();" },
  { code: "const epoch = new Date(0);" },
  { code: "cancel();" },
];

test("capture refuses real-time waits and clock reads; the shared drain still permits them", async () => {
  const sample = sourceOf(CASES);
  const covered = HELD;
  const excluded = [SHARED];
  const findings = await astGrepFindings(
    Object.fromEntries([...covered, ...excluded].map((file) => [file, sample])),
  );
  for (const file of covered) {
    expect(linesReportedBy(findings, { ruleId: RULE, file }), file).toEqual(expectedLinesOf(CASES));
  }
  for (const file of excluded) {
    expect(linesReportedBy(findings, { ruleId: RULE, file }), file).toEqual([]);
  }
});
