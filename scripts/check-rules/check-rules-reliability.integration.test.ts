import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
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

const VOID_FILE = `${FEATURE}/void-cases.ts`;
const SQLITE = "apps/feature-daemon/src/adapters/sqlite";
const MISSING_NEW = `${SQLITE}/bad-new.adapter.ts`;
const MISSING_OPEN = `${SQLITE}/bad-open.adapter.ts`;
const CONFIGURED = `${SQLITE}/good.adapter.ts`;
const SQLITE_TEST = `${SQLITE}/sample.integration.test.ts`;
const SOCKET_FILE = "packages/client/src/socket-check.ts";
const SOCKET_FAKE = "packages/client/src/_fake-socket.ts";
const CONCURRENT = "apps/cli/src/cli/hooked.adapter.integration.test.ts";
const ELSEWHERE = "tools/deep/folder/hooked.integration.test.ts";
const SEQUENTIAL = "apps/cli/src/cli/hooked.test.ts";

let findings: Awaited<ReturnType<typeof astGrepFindings>>;

beforeAll(async () => {
  const badNew = "const db = new Database(':memory:');\nexport { db };\n";
  const badOpen = "const db = Database.open(':memory:');\nexport { db };\n";
  const goodCode =
    "const db = new Database(':memory:');\ndb.run('PRAGMA busy_timeout = 5000');\nexport { db };\n";
  const socket = sourceOf(SOCKET_WRITE_CASES);
  const sample = sourceOf(EACH_HOOK_CASES);
  findings = await astGrepFindings({
    [VOID_FILE]: sourceOf(VOID_CASES),
    [MISSING_NEW]: badNew,
    [MISSING_OPEN]: badOpen,
    [CONFIGURED]: goodCode,
    [SQLITE_TEST]: badNew,
    [SOCKET_FILE]: socket,
    [SOCKET_FAKE]: socket,
    [CONCURRENT]: sample,
    [ELSEWHERE]: sample,
    [SEQUENTIAL]: sample,
  });
});

test("no-uncaught-void-promise refuses fire-and-forget void promises without real rejection handlers", () => {
  expect(linesReportedBy(findings, { ruleId: "no-uncaught-void-promise", file: VOID_FILE })).toEqual(
    expectedLinesOf(VOID_CASES),
  );
});

test("sqlite-requires-busy-timeout refuses production SQLite opens without busy_timeout", () => {
  expect(linesReportedBy(findings, { ruleId: "sqlite-requires-busy-timeout", file: MISSING_NEW })).toEqual([
    1,
  ]);
  expect(linesReportedBy(findings, { ruleId: "sqlite-requires-busy-timeout", file: MISSING_OPEN })).toEqual([
    1,
  ]);
  expect(linesReportedBy(findings, { ruleId: "sqlite-requires-busy-timeout", file: CONFIGURED })).toEqual([]);
  expect(linesReportedBy(findings, { ruleId: "sqlite-requires-busy-timeout", file: SQLITE_TEST })).toEqual(
    [],
  );
});

test("no-unchecked-socket-write refuses bare socket/transport .write() statements in production code", () => {
  expect(linesReportedBy(findings, { ruleId: "no-unchecked-socket-write", file: SOCKET_FILE })).toEqual(
    expectedLinesOf(SOCKET_WRITE_CASES),
  );
  expect(linesReportedBy(findings, { ruleId: "no-unchecked-socket-write", file: SOCKET_FAKE })).toEqual([]);
});

test("integration-test-hooks-run-once refuses per-case hooks in a file whose cases run concurrently", () => {
  const ruleId = "integration-test-hooks-run-once";

  expect(linesReportedBy(findings, { ruleId, file: CONCURRENT })).toEqual(expectedLinesOf(EACH_HOOK_CASES));
  expect(linesReportedBy(findings, { ruleId, file: ELSEWHERE })).toEqual(expectedLinesOf(EACH_HOOK_CASES));
  expect(linesReportedBy(findings, { ruleId, file: SEQUENTIAL })).toEqual([]);
});
