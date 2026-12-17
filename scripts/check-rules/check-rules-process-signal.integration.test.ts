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
 * no-raw-process-signal: kill(2) by number is reached through @seatd/host's one adapter, and every ordinary way to
 * reach process.kill elsewhere is refused with the plain call. A Bun subprocess's own kill() signals the child it
 * holds and is not this call.
 */

const RULE = "no-raw-process-signal";
/** The ways a name is read by its quoted name, kept apart from the code they sit in. */
const BY_NAME = "['kill']";
const BY_DOUBLE_QUOTED_NAME = '["kill"]';
const PROCESS_BY_NAME = "['process']";

const SIGNAL_CASES: readonly SourceLine[] = [
  { code: "declare const child: { kill(signal: string): void };" },
  { code: "process.kill(1, 'SIGTERM');", reports: 1 },
  { code: "globalThis.process.kill(1, 'SIGTERM');", reports: 1 },
  { code: `process${BY_NAME}(1, 'SIGTERM');`, reports: 1 },
  { code: `process${BY_DOUBLE_QUOTED_NAME}(1, "SIGTERM");`, reports: 1 },
  { code: `globalThis.process${BY_NAME}(1, 'SIGTERM');`, reports: 1 },
  { code: "const signalled = process.kill;", reports: 1 },
  { code: `const reached = globalThis${PROCESS_BY_NAME};`, reports: 1 },
  { code: "const { kill } = process;", reports: 1 },
  { code: "const { kill: renamed } = globalThis.process;", reports: 1 },
  { code: "const { pid, kill: another } = process;", reports: 1 },
  { code: "import nodeProcess from 'node:process';", reports: 1 },
  { code: "import * as whole from 'node:process';", reports: 1 },
  { code: "import { kill as named } from 'node:process';", reports: 1 },
  { code: 'import { kill as bare } from "process";', reports: 1 },
  { code: "import { env } from 'node:process';" },
  { code: "const { pid: own } = process;" },
  { code: "child.kill('SIGTERM');" },
  { code: "const self = process.pid;" },
];

test("no-raw-process-signal refuses process.kill however it is reached, outside the one adapter and the tests", async () => {
  const production = "apps/feature-daemon/src/adapters/widgets/signal-cases.adapter.ts";
  const adapter = "packages/host/src/posix/process-signals.adapter.ts";
  const testFile = "apps/feature-daemon/src/adapters/widgets/signal-cases.adapter.test.ts";
  const helper = "apps/feature-daemon/src/adapters/widgets/_signal-cases.ts";
  const sample = sourceOf(SIGNAL_CASES);
  const findings = await astGrepFindings({
    [production]: sample,
    [adapter]: sample,
    [testFile]: sample,
    [helper]: sample,
  });

  expect(linesReportedBy(findings, { ruleId: RULE, file: production })).toEqual(
    expectedLinesOf(SIGNAL_CASES),
  );
  expect(linesReportedBy(findings, { ruleId: RULE, file: adapter })).toEqual([]);
  expect(linesReportedBy(findings, { ruleId: RULE, file: testFile })).toEqual([]);
  expect(linesReportedBy(findings, { ruleId: RULE, file: helper })).toEqual([]);
});
