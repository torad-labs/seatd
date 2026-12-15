import { afterAll, expect, test } from "bun:test";
import type { RecordedProtocolLine } from "@seatd/protocol/pipe-recording";
import { checkCorpusContract } from "../pipe/pipe-protocol-conformance.policy.ts";
import {
  diffFrameStreams,
  parseProtocolContract,
  parseRecordedCorpus,
} from "../pipe/pipe-protocol-corpus.policy.ts";
import {
  answerCliControl,
  appFramesOf,
  buildReplayAgy,
  lifecycleMilestonesOf,
  requireFrame,
} from "./_acp-conformance-helpers.ts";
import { runAcpTierSweep, SYNTHETIC_PID } from "./_acp-conformance-sweep.ts";
import {
  actualSubtypeTierOf,
  EXPECTED_MILESTONES,
  expectedSubtypeTierOf,
  REQUIRED_INIT_CAPABILITIES,
  type RunnerTierSets,
} from "./_acp-conformance-tiers.ts";
import {
  createLineStream,
  createSessionHarness,
  findControlReply,
  type SessionHarness,
} from "./_acp-fake.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { NOTHING_TO_DO } from "./acp-desktop-commands.policy.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop <-> CLI protocol conformance suite for `seatd-pipe --acp`:
 * - partitions all 62 mapped app->CLI `control_request` subtypes into explicit capability tiers
 *   (`supported`, `rewind_files` partial, `noop`, `unsupported_request`) and verifies both response
 *   shapes and real side effects;
 * - replays the recorded corpus lifecycle with a clean structural frame diff.
 *
 * The sweep's `stop_task` is the real one (`_acp-conformance-sweep.ts`): a real shell runs the swept task's command
 * as `agy` would start it, the connection's own stop finds and signals it, and what the sweep holds is what the system
 * then says of that shell.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const CONTRACT_PATH = "fixtures/desktop-cli-protocol/protocol-contract.json";
const CORPUS_PATH = "fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl";
const EXPECTED_APP_SUBTYPES = 62;
const EXPECTED_RESULT_COUNT = 2;

const ACP_TIERS: RunnerTierSets = {
  supported: new Set([
    "initialize",
    "interrupt",
    "stop_task",
    "cancel_async_message",
    "background_tasks",
    "set_message_waiting",
    "set_model",
    "set_permission_mode",
    "apply_flag_settings",
    "get_settings",
    "mcp_status",
    "mcp_reconnect",
    "mcp_set_servers",
    "get_context_usage",
    "get_usage",
    "get_binary_version",
    "rename_session",
    "reload_skills",
  ]),
  noop: new Set([
    "end_session",
    "seed_read_state",
    "prompt_draft_activity",
    "set_prompt_suggestions_paused",
    "set_chrome_browser_hints",
    "submit_feedback",
    "submit_survey_feedback",
    "message_rated",
  ]),
};

async function replayCorpusThroughAcp(
  corpus: readonly RecordedProtocolLine[],
): Promise<readonly JsonRecord[]> {
  let forwardMcp: SdkMessageForwarder | undefined;
  let promptCount = 0;
  const secondTurnDone = Promise.withResolvers<AcpAnswer>();
  let harnessRef: SessionHarness | undefined;
  const agy = buildReplayAgy({
    getHarness: (): SessionHarness => {
      if (harnessRef === undefined) {
        throw new Error("Harness not initialized");
      }
      return harnessRef;
    },
    getForward: (): SdkMessageForwarder | undefined => forwardMcp,
    secondTurnDone,
    onPrompt: (count: number): void => {
      promptCount = count;
    },
  });
  const harness = createSessionHarness({
    argv: ["--model", "claude-antigravity--gem-4-neon", "--output-format", "stream-json"],
    agy,
    onBridgeForward: (forward: SdkMessageForwarder): void => {
      forwardMcp = forward;
    },
  });
  harnessRef = harness;
  const stdin = createLineStream();
  const session = runAcpSession({ ...harness.deps, pid: SYNTHETIC_PID }, stdin.iterable);
  const app = appFramesOf(corpus);

  const mcpReply = wireObject([
    ["mcp_response", { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }] } }],
  ]);
  stdin.push(app.findControl("initialize"));
  await waitUntil(() => findControlReply(harness.emitted, "req-init") !== undefined);
  stdin.push(requireFrame(app.users[0], "user-1"));
  await answerCliControl(harness, stdin, "can_use_tool", { behavior: "allow" });
  await answerCliControl(harness, stdin, "mcp_message", mcpReply);
  await waitUntil(() => harness.emitted.some((line) => stringField(line, "type") === "result"));
  stdin.push(app.findControl("set_model"));
  await waitUntil(() => findControlReply(harness.emitted, "req-model-1") !== undefined);
  stdin.push(requireFrame(app.users[1], "user-2"));
  await waitUntil(() => promptCount === EXPECTED_RESULT_COUNT);
  stdin.push(app.findControl("interrupt"));
  await waitUntil(() => findControlReply(harness.emitted, "req-int-1") !== undefined);
  secondTurnDone.resolve({ kind: "result", result: { stopReason: "cancelled" } });
  await waitUntil(
    () =>
      harness.emitted.filter((line) => stringField(line, "type") === "result").length ===
      EXPECTED_RESULT_COUNT,
  );
  stdin.end();
  await session;
  return harness.emitted;
}

test("ACP classifies all 62 contract subtypes into exact support tiers with verified side effects", async () => {
  const contract = parseProtocolContract(await Bun.file(CONTRACT_PATH).json());
  expect(contract.appToCliControlRequests).toHaveLength(EXPECTED_APP_SUBTYPES);
  expect([...NOTHING_TO_DO].sort()).toEqual([...ACP_TIERS.noop].sort());
  const knownSubtypes = [...ACP_TIERS.supported, "rewind_files", ...ACP_TIERS.noop];
  expect(knownSubtypes.every((name) => contract.appToCliControlRequests.includes(name))).toBe(true);

  const sweep = await runAcpTierSweep(contract.appToCliControlRequests);
  expect(
    REQUIRED_INIT_CAPABILITIES.every(
      (field) => sweep.initPayload !== undefined && field in sweep.initPayload,
    ),
  ).toBe(true);

  const actual = sweep.sent.map((entry) => ({
    subtype: entry.subtype,
    tier: actualSubtypeTierOf(entry.subtype, findControlReply(sweep.emitted, entry.id), ACP_TIERS),
  }));
  const expected = sweep.sent.map((entry) => ({
    subtype: entry.subtype,
    tier: expectedSubtypeTierOf(entry.subtype, ACP_TIERS),
  }));
  expect(actual).toEqual(expected);
  // `stop_task` answered success (its tier above) of this: the task's own shell ended by the stop's signal, alone.
  expect(sweep.stopped).toEqual({ signal: "SIGTERM", isNeighbourRunning: true });
  expect(sweep.agyMethods).toContain("session/set_config_option:model");
  expect(sweep.agyMethods).toContain("session/set_config_option:thought_level");
  expect(sweep.agyMethods).toContain("session/set_mode:");
  expect(sweep.agyMethods).toContain("session/resume:");
  expect(sweep.agyMethods).toContain("session/cancel:");
  expect(stringField(recordField(sweep.invalidWaitingReply, "response"), "subtype")).toBe("error");
  expect(sweep.transcriptLines.some((line) => line.includes('"customTitle":"Conformance Check"'))).toBe(true);
});

test("replays the recorded corpus lifecycle through runAcpSession with a clean frame diff", async () => {
  const contract = parseProtocolContract(await Bun.file(CONTRACT_PATH).json());
  const corpus = parseRecordedCorpus(await Bun.file(CORPUS_PATH).text());
  const emitted = await replayCorpusThroughAcp(corpus);

  const emittedReport = checkCorpusContract(
    emitted.map((frame) => ({
      ts: "2026-11-24T14:00:00.000Z",
      dir: "cli->app" as const,
      seat: "acp-conformance",
      frame,
    })),
    contract,
  );
  expect(emittedReport.unknownCliFrames).toEqual([]);
  expect(emittedReport.unknownCliSubtypes).toEqual([]);
  expect(diffFrameStreams(EXPECTED_MILESTONES, lifecycleMilestonesOf(emitted))).toEqual([]);
});
