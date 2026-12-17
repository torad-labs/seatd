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
 * The rules that keep the Codex translator's decisions in its tables (ast-grep/rules/codex-*.yml), each held to
 * cases: a line it must report and a line it must not. A rule is judged one line of a file at a time, so each case
 * is one line. The same lines are written to a file the rule covers, which must report exactly the lines marked,
 * and to files it does not cover, which must report none.
 */

const CODEX = "apps/pipe/src/codex";

interface RuleScope {
  readonly ruleId: string;
  readonly cases: readonly SourceLine[];
  /** Files the rule covers: each must report exactly the marked lines. */
  readonly covered: readonly string[];
  /** Files it leaves out: each must report nothing, whatever the lines hold. */
  readonly left: readonly string[];
}

/** The lines the rule reports in each file, when every file holds the cases. */
async function linesReportedIn({
  ruleId,
  cases,
  covered,
  left,
}: RuleScope): Promise<Record<string, number[]>> {
  const sample = sourceOf(cases);
  const files = [...covered, ...left];
  const findings = await astGrepFindings(Object.fromEntries(files.map((file) => [file, sample])));
  return Object.fromEntries(files.map((file) => [file, linesReportedBy(findings, { ruleId, file })]));
}

/** The lines the rule must report in each file: the marked lines in a file it covers, none in one it leaves out. */
function linesExpectedIn({ cases, covered, left }: RuleScope): Record<string, number[]> {
  return Object.fromEntries([
    ...covered.map((file) => [file, expectedLinesOf(cases)]),
    ...left.map((file) => [file, []]),
  ]);
}

/** Where a rule over every file of the Codex folder does not look: its tests and test helpers, and other folders. */
const OUTSIDE_CODEX_FILES = [
  `${CODEX}/sample-cases.service.test.ts`,
  `${CODEX}/_sample-cases.ts`,
  "apps/pipe/src/acp/sample-cases.service.ts",
];

const REQUEST_CASES: readonly SourceLine[] = [
  { code: "const naming = codexRequestNameOf(request);" },
  {
    code: 'if (naming.kind === "named" && isCodexServedOn(naming.name, "at-once")) { AT_ONCE(naming.name)(state, asked); }',
  },
  {
    code: 'function codexRequestNameOf(request) { const subtype = stringField(request, "subtype"); return subtype; }',
  },
  {
    code: 'function handleCodexControlResponse(state, line) { return stringField(response, "subtype") === "success"; }',
  },
  {
    code: 'if (naming.kind === "named" && naming.name === "update_queued_message") { sendNow(); }',
    reports: 1,
  },
  { code: 'if ("interrupt" === name) { stop(); }', reports: 1 },
  { code: 'const isStop = requestName !== "interrupt";', reports: 1 },
  { code: 'switch (naming.name) { case "interrupt": stop(); }', reports: 1 },
  { code: "const kind = request.subtype as string;", reports: 1 },
  { code: 'const KEYS = new Set(["subtype", "priority"]);', reports: 1 },
  { code: "const key = `subtype`;", reports: 1 },
  { code: "const { subtype } = request;", reports: 1 },
  { code: "const { subtype: renamed } = request;", reports: 1 },
  { code: 'if (["x"].includes(request?.subtype!)) { run(); }', reports: 1 },
  { code: 'function other(request) { return stringField(request, "subtype"); }', reports: 1 },
];

const EVENT_CASES: readonly SourceLine[] = [
  { code: 'const field = "error";' },
  { code: 'const mode = "plan";' },
  { code: 'const word = "warning";' },
  { code: 'if (method === "something/else") { other(); }' },
  { code: 'const text = "item/started and then more";' },
  { code: 'if (method === "turn/completed") { end(); }', reports: 1 },
  { code: "if (method === 'item/started') { start(); }", reports: 1 },
  { code: 'switch (item.type) { case "commandExecution": run(); }', reports: 1 },
  { code: 'const KNOWN = new Set(["thread/started", "turn/started"]);', reports: 2 },
  { code: "const method = `item/agentMessage/delta`;", reports: 1 },
  { code: 'const KINDS = new Map([["webSearch", search]]);', reports: 1 },
  { code: 'const word = "completed";' },
  { code: 'if (method.startsWith("item/")) { step(); }', reports: 1 },
  { code: 'if (method.endsWith("/requestApproval")) { ask(); }', reports: 1 },
  { code: 'if (method.includes("mcpServer/elicitation")) { ask(); }', reports: 1 },
  { code: "const prefix = `thread/realtime/`;", reports: 1 },
];

const STATUS_CASES: readonly SourceLine[] = [
  { code: 'const written = { status: "completed" };' },
  { code: "const status = outcome;" },
  { code: "const label = `statusLine`;" },
  { code: 'function turnOutcomeOf(params) { return stringField(params, "status"); }' },
  { code: "function turnEndOf(turn) { const { status } = turn; return status; }" },
  { code: "function itemEndOf(item) { return item.status; }" },
  { code: "const status = turn.status;", reports: 1 },
  { code: 'const status = stringField(turn, "status");', reports: 1 },
  { code: 'const value = turn["status"];', reports: 1 },
  { code: "const { status } = turn;", reports: 1 },
  { code: "const { status: shown } = turn;", reports: 1 },
  { code: "function elsewhere(item) { return item.status; }", reports: 1 },
];

const TURN_END_CASES: readonly SourceLine[] = [
  { code: "state.activeTurnId = undefined;" },
  { code: "const turnId = state.activeTurnId;" },
  { code: "state.activeTurnDone = undefined;" },
  { code: "state.activeTurnDone.resolve(outcome);", reports: 1 },
  { code: "state.activeTurnDone?.resolve(outcome);", reports: 1 },
  { code: "live.state.activeTurnDone.resolve();", reports: 1 },
  { code: "state.activeTurnId = turnId;", reports: 1 },
  { code: "state.activeTurnId = response.turn.id;", reports: 1 },
  { code: "state.activeTurnId ??= turnId;", reports: 1 },
  { code: "state.activeTurnId ||= turnId;", reports: 1 },
  { code: "state.activeTurnDone ??= done;", reports: 1 },
];

const INTERRUPT_CASES: readonly SourceLine[] = [
  {
    code: 'function interruptStartedTurn(state, live, turn) { void live.connection.request("turn/interrupt", { turnId: turn.id }); }',
  },
  { code: 'state.deps.log("seatd-pipe --codex: turn/interrupt for the turn was refused");' },
  { code: 'const subtype = "interrupt";' },
  { code: 'void state.live.connection.request("turn/interrupt", { threadId, turnId });', reports: 1 },
  { code: "void live.connection.request('turn/interrupt', params);", reports: 1 },
  { code: "const method = `turn/interrupt`;", reports: 1 },
  {
    code: 'function requestCodexInterrupt(state) { void state.live.connection.request("turn/interrupt", {}); }',
    reports: 1,
  },
  {
    code: 'const interruptStartedTurn = (live) => live.connection.request("turn/interrupt", {});',
    reports: 1,
  },
  { code: 'const read = await live.connection.request("thread/read", { threadId });' },
  { code: 'type CodexClientMethod = "turn/start" | "turn/interrupt";' },
  { code: "void live.connection.request(method, params);", reports: 1 },
  { code: 'void live.connection.request(["turn", "interrupt"].join("/"), params);', reports: 1 },
  { code: 'void live.connection.request("turn/" + part, params);', reports: 1 },
  { code: "void connection.post(METHODS.stop, params);", reports: 1 },
];

const CONNECTION_CASES: readonly SourceLine[] = [
  { code: "const live = line.live;" },
  { code: "line.live.drawer.onUpdate(update);" },
  { code: "const { connection } = line.live;" },
  { code: "function liveLineOf(state, connection, message) { const { live } = state; return live; }" },
  { code: "function detachDeadCodexSession(state, connection) { state.live = undefined; }" },
  { code: "function dropApprovals(state) { return state.live?.connection; }" },
  { code: "const live = state.live;", reports: 1 },
  { code: "if (state.live === undefined) { return; }", reports: 1 },
  { code: "const connection = state.live?.connection;", reports: 1 },
  { code: "const { live } = state;", reports: 1 },
  { code: "const { live: current } = state;", reports: 1 },
  { code: "function handle(state, line) { return state.live; }", reports: 1 },
];

test("codex-requests-by-table lets two functions read a request name and never compares it", async () => {
  const scope: RuleScope = {
    ruleId: "codex-requests-by-table",
    cases: REQUEST_CASES,
    covered: [`${CODEX}/sample-cases.service.ts`],
    left: OUTSIDE_CODEX_FILES,
  };
  expect(await linesReportedIn(scope)).toEqual(linesExpectedIn(scope));
});

test("codex-events-by-table keeps Codex's method and step names in the three tables", async () => {
  const scope: RuleScope = {
    ruleId: "codex-events-by-table",
    cases: EVENT_CASES,
    covered: [`${CODEX}/sample-cases.service.ts`],
    left: [
      ...OUTSIDE_CODEX_FILES,
      `${CODEX}/codex-notifications.policy.ts`,
      `${CODEX}/codex-server-requests.policy.ts`,
      `${CODEX}/codex-items.policy.ts`,
    ],
  };
  expect(await linesReportedIn(scope)).toEqual(linesExpectedIn(scope));
});

test("codex-turn-status-by-table lets only the three table readers read a status", async () => {
  const scope: RuleScope = {
    ruleId: "codex-turn-status-by-table",
    cases: STATUS_CASES,
    covered: [`${CODEX}/sample-cases.service.ts`],
    left: OUTSIDE_CODEX_FILES,
  };
  expect(await linesReportedIn(scope)).toEqual(linesExpectedIn(scope));
});

test("codex-turn-ends-in-one-place lets only the completion service name and end a turn", async () => {
  const scope: RuleScope = {
    ruleId: "codex-turn-ends-in-one-place",
    cases: TURN_END_CASES,
    covered: [`${CODEX}/sample-cases.service.ts`],
    left: [...OUTSIDE_CODEX_FILES, `${CODEX}/codex-turn-completion.service.ts`],
  };
  expect(await linesReportedIn(scope)).toEqual(linesExpectedIn(scope));
});

test("codex-interrupts-a-started-turn lets only interruptStartedTurn send turn/interrupt, named where sent", async () => {
  const scope: RuleScope = {
    ruleId: "codex-interrupts-a-started-turn",
    cases: INTERRUPT_CASES,
    covered: [`${CODEX}/sample-cases.service.ts`, `${CODEX}/codex-interrupt.service.ts`],
    left: OUTSIDE_CODEX_FILES,
  };
  expect(await linesReportedIn(scope)).toEqual(linesExpectedIn(scope));
});

test("codex-lines-carry-their-connection lets three functions read the current Codex where lines are taken in", async () => {
  const scope: RuleScope = {
    ruleId: "codex-lines-carry-their-connection",
    cases: CONNECTION_CASES,
    covered: [
      `${CODEX}/codex-live-line.service.ts`,
      `${CODEX}/codex-incoming.service.ts`,
      `${CODEX}/codex-events.service.ts`,
    ],
    left: [...OUTSIDE_CODEX_FILES, `${CODEX}/codex-session.service.ts`],
  };
  expect(await linesReportedIn(scope)).toEqual(linesExpectedIn(scope));
});
