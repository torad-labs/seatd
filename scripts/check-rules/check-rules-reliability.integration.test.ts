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

const NON_ATOMIC_WRITE_CASES: readonly SourceLine[] = [
  { code: "export async function save(path: string): Promise<void> {" },
  { code: "  await Bun.write(path, '{}');", reports: 1 },
  { code: "  writeFileSync(path, '{}');", reports: 1 },
  { code: "}" },
];

test("no-non-atomic-json-write refuses non-atomic writes in ACP/Codex production code only", async () => {
  const acpProd = "apps/pipe/src/acp/state.adapter.ts";
  const codexProd = "apps/pipe/src/codex/state.adapter.ts";
  const acpTest = "apps/pipe/src/acp/state.adapter.test.ts";
  const otherProd = "apps/cli/src/commands/other.adapter.ts";
  const sample = sourceOf(NON_ATOMIC_WRITE_CASES);
  const findings = await astGrepFindings({
    [acpProd]: sample,
    [codexProd]: sample,
    [acpTest]: sample,
    [otherProd]: sample,
  });

  const expected = expectedLinesOf(NON_ATOMIC_WRITE_CASES);
  expect(linesReportedBy(findings, { ruleId: "no-non-atomic-json-write", file: acpProd })).toEqual(expected);
  expect(linesReportedBy(findings, { ruleId: "no-non-atomic-json-write", file: codexProd })).toEqual(
    expected,
  );
  expect(linesReportedBy(findings, { ruleId: "no-non-atomic-json-write", file: acpTest })).toEqual([]);
  expect(linesReportedBy(findings, { ruleId: "no-non-atomic-json-write", file: otherProd })).toEqual([]);
});
