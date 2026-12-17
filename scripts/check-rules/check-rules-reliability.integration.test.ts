import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  expectedLinesOf,
  FEATURE,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const VOID_CASES: readonly SourceLine[] = [
  { code: "declare const run: () => Promise<void>;" },
  { code: "declare const log: (error: unknown) => void;" },
  { code: "void run();", reports: 1 },
  { code: "void run().then(() => log('ok'));", reports: 1 },
  { code: "void run().then(/* comment */ () => log('ok'));", reports: 1 },
  { code: "void run().catch();", reports: 1 },
  { code: "void run().catch(undefined);", reports: 1 },
  { code: "void run().then(() => log('ok'), undefined);", reports: 1 },
  { code: "void run().catch((error: unknown) => { throw error; });", reports: 1 },
  { code: "void run().finally(() => log('done'));", reports: 1 },
  { code: "void (async () => { await run(); })();", reports: 1 },
  { code: "void run().catch((error: unknown) => log(error));" },
  { code: "void run().then(() => log('ok'), (error: unknown) => log(error));" },
  { code: "void (run().catch((error: unknown) => log(error)));" },
];

const SOCKET_WRITE_CASES: readonly SourceLine[] = [
  { code: "declare const socket: { write(bytes: Uint8Array): number };" },
  { code: "declare const peer: { write(bytes: Uint8Array): number };" },
  { code: "declare const session: { socket: { write(bytes: Uint8Array): number } };" },
  { code: "declare const connection: { transport: { write(bytes: Uint8Array): number } };" },
  { code: "declare const bytes: Uint8Array;" },
  { code: "socket.write(bytes);", reports: 1 },
  { code: "peer.write(bytes);", reports: 1 },
  { code: "session.socket.write(bytes);", reports: 1 },
  { code: "connection.transport.write(bytes);", reports: 1 },
  { code: "const written = socket.write(bytes); if (written < 0) { throw new Error('gone'); }" },
  { code: "if (peer.write(bytes) < 0) { throw new Error('gone'); }" },
];

test("no-uncaught-void-promise refuses fire-and-forget void promises without real rejection handlers", async () => {
  const file = `${FEATURE}/void-cases.ts`;
  const findings = await astGrepFindings({ [file]: sourceOf(VOID_CASES) });

  expect(linesReportedBy(findings, { ruleId: "no-uncaught-void-promise", file })).toEqual(
    expectedLinesOf(VOID_CASES),
  );
});

test("sqlite-requires-busy-timeout refuses production SQLite opens without busy_timeout", async () => {
  const missingNew = "apps/feature-daemon/src/adapters/sqlite/bad-new.adapter.ts";
  const missingOpen = "apps/feature-daemon/src/adapters/sqlite/bad-open.adapter.ts";
  const configured = "apps/feature-daemon/src/adapters/sqlite/good.adapter.ts";
  const testFile = "apps/feature-daemon/src/adapters/sqlite/sample.integration.test.ts";
  const badNew = "const db = new Database(':memory:');\nexport { db };\n";
  const badOpen = "const db = Database.open(':memory:');\nexport { db };\n";
  const goodCode =
    "const db = new Database(':memory:');\ndb.run('PRAGMA busy_timeout = 5000');\nexport { db };\n";
  const findings = await astGrepFindings({
    [missingNew]: badNew,
    [missingOpen]: badOpen,
    [configured]: goodCode,
    [testFile]: badNew,
  });

  expect(linesReportedBy(findings, { ruleId: "sqlite-requires-busy-timeout", file: missingNew })).toEqual([
    1,
  ]);
  expect(linesReportedBy(findings, { ruleId: "sqlite-requires-busy-timeout", file: missingOpen })).toEqual([
    1,
  ]);
  expect(linesReportedBy(findings, { ruleId: "sqlite-requires-busy-timeout", file: configured })).toEqual([]);
  expect(linesReportedBy(findings, { ruleId: "sqlite-requires-busy-timeout", file: testFile })).toEqual([]);
});

test("no-unchecked-socket-write refuses bare socket/transport .write() statements in production code", async () => {
  const prodFile = "packages/client/src/socket-check.ts";
  const testFile = "packages/client/src/_fake-socket.ts";
  const sample = sourceOf(SOCKET_WRITE_CASES);
  const findings = await astGrepFindings({ [prodFile]: sample, [testFile]: sample });

  expect(linesReportedBy(findings, { ruleId: "no-unchecked-socket-write", file: prodFile })).toEqual(
    expectedLinesOf(SOCKET_WRITE_CASES),
  );
  expect(linesReportedBy(findings, { ruleId: "no-unchecked-socket-write", file: testFile })).toEqual([]);
});

const SINGLE = "'";
const DOUBLE = '"';
const TICK = "`";
const EACH_HOOK_CASES: readonly SourceLine[] = [
  { code: "import { afterAll, afterEach, beforeAll, beforeEach } from 'bun:test';", reports: 2 },
  { code: "import * as hooks from 'bun:test';" },
  { code: "beforeAll(() => undefined);" },
  { code: "afterAll(() => undefined);" },
  { code: "hooks.afterAll(() => undefined);" },
  { code: "beforeEach(() => undefined);", reports: 1 },
  { code: "afterEach(() => undefined);", reports: 1 },
  { code: "hooks.afterEach(() => undefined);", reports: 1 },
  { code: "const { afterEach: cleanup } = hooks;", reports: 1 },
  { code: "const { beforeEach } = hooks;", reports: 1 },
  { code: `hooks[${SINGLE}afterEach${SINGLE}](() => undefined);`, reports: 1 },
  { code: `hooks[${DOUBLE}beforeEach${DOUBLE}](() => undefined);`, reports: 1 },
  { code: `hooks[${TICK}afterEach${TICK}](() => undefined);`, reports: 1 },
  { code: "const words = 'afterEach runs around each case';" },
  { code: "const name = 'afterEach';" },
  { code: "// afterEach and beforeEach are named in this comment" },
];

test("integration-test-hooks-run-once refuses per-case hooks in a file whose cases run concurrently", async () => {
  const concurrent = "apps/cli/src/cli/hooked.adapter.integration.test.ts";
  const elsewhere = "tools/deep/folder/hooked.integration.test.ts";
  const sequential = "apps/cli/src/cli/hooked.test.ts";
  const sample = sourceOf(EACH_HOOK_CASES);
  const findings = await astGrepFindings({ [concurrent]: sample, [elsewhere]: sample, [sequential]: sample });
  const ruleId = "integration-test-hooks-run-once";

  expect(linesReportedBy(findings, { ruleId, file: concurrent })).toEqual(expectedLinesOf(EACH_HOOK_CASES));
  expect(linesReportedBy(findings, { ruleId, file: elsewhere })).toEqual(expectedLinesOf(EACH_HOOK_CASES));
  expect(linesReportedBy(findings, { ruleId, file: sequential })).toEqual([]);
});
