import { expect, test } from "bun:test";
import { requestBodyForSubtype } from "../acp/_acp-conformance-helpers.ts";
import {
  actualSubtypeTierOf,
  expectedSubtypeTierOf,
  REQUIRED_INIT_CAPABILITIES,
  type RunnerTierSets,
} from "../acp/_acp-conformance-tiers.ts";
import { controlLine, createLineStream, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { DESKTOP_REQUEST_NAMES } from "../acp/acp-desktop-request-names.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { parseProtocolContract } from "../pipe/pipe-protocol-corpus.policy.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { CODEX_DECISION_ROWS } from "./codex-request-decisions.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * Desktop <-> CLI protocol conformance suite for `seatd-pipe --codex`:
 * - partitions all 62 mapped app->CLI `control_request` subtypes into explicit capability tiers
 *   (`supported`, `rewind_files` partial, `noop`, `unsupported_request` including `stop_task`), and a name Desktop
 *   never sends into `broken_line`,
 *   verifying both response shapes and mutated session state on a follow-up turn;
 * - verifies pre-init control ordering and mid-turn `set_model` usage attribution (`result.modelUsage`).
 */

const CONTRACT_PATH = "fixtures/desktop-cli-protocol/protocol-contract.json";
const EXPECTED_APP_SUBTYPES = 62;
const SYNTHETIC_PID = 5150;
const INITIAL_CODEX_MODEL = "claude-oai--6.2-sol";
const SWITCHED_CODEX_MODEL = "claude-oai--6.2-astra";
const CLOCK_START = 1_700_000_000_000;
const CLOCK_STEP = 25;
const DESKTOP_SERVER = "ccd_turn";
const SAMPLE_INPUT_TOKENS = 400;
const SAMPLE_OUTPUT_TOKENS = 50;

const CODEX_TIERS: RunnerTierSets = {
  supported: new Set([
    "initialize",
    "interrupt",
    "cancel_async_message",
    "background_tasks",
    "set_model",
    "set_permission_mode",
    "apply_flag_settings",
    "get_settings",
    "set_cwd",
    "mcp_set_servers",
    "mcp_reconnect",
    "mcp_toggle",
    "mcp_status",
    "get_context_usage",
    "get_usage",
    "get_binary_version",
    "rename_session",
  ]),
  noop: new Set([
    "end_session",
    "seed_read_state",
    "prompt_draft_activity",
    "set_message_waiting",
    "set_prompt_suggestions_paused",
    "set_chrome_browser_hints",
    "submit_feedback",
    "submit_survey_feedback",
    "message_rated",
    "host_sleep_notice",
  ]),
  known: new Set(DESKTOP_REQUEST_NAMES),
};

const NOTHING_TO_DO_ON_CODEX: readonly string[] = CODEX_DECISION_ROWS.filter(
  ([, decision]) => decision.kind === "nothing-to-do",
).map(([name]) => name);

function createConformanceCodex(turnGate?: Promise<void>): FakeRpc {
  let turnCount = 0;
  return createFakeCodex(async (method, _params, self): Promise<CodexAnswer> => {
    if (method === "initialize") {
      return { kind: "result", result: { userAgent: "codex/0.170.0" } };
    }
    if (method === "model/list") {
      return {
        kind: "result",
        result: {
          data: [
            {
              id: "gpt-6.2-sol",
              model: "gpt-6.2-sol",
              displayName: "GPT-6.2-Sol",
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            },
            {
              id: "gpt-6.2-astra",
              model: "gpt-6.2-astra",
              displayName: "GPT-6.2-Astra",
              isDefault: false,
              supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
            },
          ],
        },
      };
    }
    if (method === "thread/start" || method === "thread/resume") {
      return { kind: "result", result: { thread: { id: "thread-conformance-1" } } };
    }
    if (method === "turn/start") {
      turnCount += 1;
      if (turnCount === 1 && turnGate !== undefined) {
        self.emit({
          jsonrpc: "2.0",
          method: "item/started",
          params: { item: { id: "task-live-1", type: "commandExecution", command: "sleep 30" } },
        });
        await turnGate;
      }
      self.emit({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          tokenUsage: {
            last: {
              inputTokens: SAMPLE_INPUT_TOKENS,
              cachedInputTokens: 0,
              cacheWriteInputTokens: 0,
              outputTokens: SAMPLE_OUTPUT_TOKENS,
            },
          },
        },
      });
      self.emit({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { turn: { id: `t-${turnCount}`, status: "completed" } },
      });
      return { kind: "result", result: { turn: { id: `t-${turnCount}` } } };
    }
    return { kind: "result", result: {} };
  });
}

/** Each start is the next of `codexes`. */
function createCodexConformanceHarness(...codexes: FakeRpc[]): {
  readonly deps: CodexSessionDeps;
  readonly emitted: JsonRecord[];
  readonly transcriptLines: string[];
} {
  const emitted: JsonRecord[] = [];
  const transcriptLines: string[] = [];
  let seq = 0;
  let clock = CLOCK_START;
  const deps: CodexSessionDeps = {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    realFolderOf: (path: string): string => path,
    moveSession: (): void => undefined,
    pid: SYNTHETIC_PID,
    launch: parseClaudeArgs([
      "--stands-in-for=/opt/claude/2.1.330/claude",
      `--model=${INITIAL_CODEX_MODEL}`,
      "--session-id=codex-conformance-1",
    ]),
    now: () => {
      clock += CLOCK_STEP;
      return clock;
    },
    uuid: () => {
      seq += 1;
      return `cx-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: () => Promise.resolve({ connection: codexes.shift()?.connection, reason: "" }),
    startSdkBridge: () =>
      Promise.resolve({
        urlPrefix: "http://127.0.0.1:42100/mcp",
        token: "tok",
        close: (): void => undefined,
      }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: (line: string): Promise<void> => {
        transcriptLines.push(line);
        return Promise.resolve();
      },
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
  };
  return { deps, emitted, transcriptLines };
}

async function runCodexTierSweep(subtypes: readonly string[]): Promise<{
  readonly initPayload: JsonRecord | undefined;
  readonly emitted: readonly JsonRecord[];
  readonly transcriptLines: readonly string[];
  readonly turnParams: JsonRecord | undefined;
  readonly sent: readonly { readonly id: string; readonly subtype: string }[];
}> {
  const firstTurnGate = Promise.withResolvers<void>();
  // Reconnecting a server restarts Codex, so the last turn runs on a second one.
  const restarted = createConformanceCodex();
  const harness = createCodexConformanceHarness(createConformanceCodex(firstTurnGate.promise), restarted);
  const stdin = createLineStream();
  const session = runCodexSession(harness.deps, stdin.iterable);

  const initId = "codex-0-initialize";
  stdin.push(controlLine(initId, { subtype: "initialize", sdkMcpServers: [DESKTOP_SERVER] }));
  await waitUntil(() => findControlReply(harness.emitted, initId) !== undefined);
  stdin.push({ type: "user", uuid: "u-task", message: { role: "user", content: "Start command" } });
  await waitUntil(() => JSON.stringify(harness.emitted).includes("task-live-1"));

  const others = [...subtypes.filter((subtype) => subtype !== "initialize"), "future_desktop_control"];
  const sent = [{ id: initId, subtype: "initialize" }];
  for (const [index, subtype] of others.entries()) {
    const id = `codex-${index + 1}-${subtype}`;
    sent.push({ id, subtype });
    stdin.push(
      controlLine(
        id,
        requestBodyForSubtype(subtype, { model: SWITCHED_CODEX_MODEL, sdkServer: DESKTOP_SERVER }),
      ),
    );
  }
  firstTurnGate.resolve();
  await waitUntil(() => sent.every((entry) => findControlReply(harness.emitted, entry.id) !== undefined));
  stdin.push({ type: "user", uuid: "u-verify", message: { role: "user", content: "Verify settings" } });
  await waitUntil(
    () => harness.emitted.filter((line) => stringField(line, "type") === "result").length === 2,
  );
  stdin.end();
  await session;
  return {
    initPayload: recordField(recordField(findControlReply(harness.emitted, initId), "response"), "response"),
    emitted: harness.emitted,
    transcriptLines: harness.transcriptLines,
    turnParams: restarted.calls.filter((call) => call.method === "turn/start").at(-1)?.params,
    sent,
  };
}

test("Codex classifies all 62 contract subtypes into exact support tiers with verified state updates", async () => {
  const contract = parseProtocolContract(await Bun.file(CONTRACT_PATH).json());
  expect(contract.appToCliControlRequests).toHaveLength(EXPECTED_APP_SUBTYPES);
  expect([...NOTHING_TO_DO_ON_CODEX].sort()).toEqual([...CODEX_TIERS.noop].sort());
  const knownSubtypes = [...CODEX_TIERS.supported, "rewind_files", ...CODEX_TIERS.noop];
  expect(knownSubtypes.every((name) => CODEX_TIERS.known?.has(name) === true)).toBe(true);

  const sweep = await runCodexTierSweep(contract.appToCliControlRequests);
  expect(
    REQUIRED_INIT_CAPABILITIES.every(
      (field) => sweep.initPayload !== undefined && field in sweep.initPayload,
    ),
  ).toBe(true);

  const actual = sweep.sent.map((entry) => ({
    subtype: entry.subtype,
    tier: actualSubtypeTierOf(entry.subtype, findControlReply(sweep.emitted, entry.id), CODEX_TIERS),
  }));
  const expected = sweep.sent.map((entry) => ({
    subtype: entry.subtype,
    tier: expectedSubtypeTierOf(entry.subtype, CODEX_TIERS),
  }));
  expect(actual).toEqual(expected);
  expect(sweep.turnParams?.model).toBe("gpt-6.2-astra");
  expect(sweep.turnParams?.effort).toBe("high");
  expect(sweep.turnParams?.threadId).toBe("thread-conformance-1");
  expect(sweep.transcriptLines.some((line) => line.includes('"customTitle":"Conformance Check"'))).toBe(true);
});

test("preserves pre-init control ordering and keeps active turn modelUsage when set_model runs mid-turn", async () => {
  const gate = Promise.withResolvers<void>();
  const codex = createConformanceCodex(gate.promise);
  const harness = createCodexConformanceHarness(codex);
  const stdin = createLineStream();
  const session = runCodexSession(harness.deps, stdin.iterable);

  stdin.push(controlLine("pre-init", { subtype: "initialize" }));
  stdin.push(controlLine("pre-model", { subtype: "set_model", model: INITIAL_CODEX_MODEL }));
  await waitUntil(() => findControlReply(harness.emitted, "pre-model") !== undefined);
  const replyOrder = harness.emitted
    .filter((line) => stringField(line, "type") === "control_response")
    .map((line) => stringField(recordField(line, "response"), "request_id"));
  expect(replyOrder).toEqual(["pre-init", "pre-model"]);

  stdin.push({ type: "user", uuid: "u-mid", message: { role: "user", content: "Run on sol" } });
  await waitUntil(() => codex.calls.some((call) => call.method === "turn/start"));
  stdin.push(controlLine("mid-model", { subtype: "set_model", model: SWITCHED_CODEX_MODEL }));
  await waitUntil(() => findControlReply(harness.emitted, "mid-model") !== undefined);
  gate.resolve();
  await waitUntil(() => harness.emitted.some((line) => stringField(line, "type") === "result"));
  stdin.end();
  await session;

  const resultLine = harness.emitted.find((line) => stringField(line, "type") === "result");
  const modelUsage = recordField(resultLine, "modelUsage");
  expect(Object.keys(modelUsage ?? {})).toEqual([INITIAL_CODEX_MODEL]);
});
