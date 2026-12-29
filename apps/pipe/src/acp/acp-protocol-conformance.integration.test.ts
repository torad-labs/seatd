import { afterAll, expect, test } from "bun:test";
import type { RecordedProtocolLine } from "@seatd/protocol/pipe-recording";
import recorded from "../../../../fixtures/desktop-cli-protocol/desktop-requests.json" with { type: "json" };
import { checkCorpusContract } from "../pipe/pipe-protocol-conformance.policy.ts";
import {
  diffFrameStreams,
  parseProtocolContract,
  parseRecordedCorpus,
} from "../pipe/pipe-protocol-corpus.policy.ts";
import { runAgyDesktop } from "../stream/pipe-agy-desktop.service.ts";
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
import type { AgentAnswer, JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { DESKTOP_REQUEST_NAMES } from "./acp-desktop-request-names.policy.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { DECLARED_FEATURE_NAMES, decisionOf } from "./acp-request-decisions.policy.ts";

/*
 * Desktop <-> CLI protocol conformance suite for `seatd-pipe --agy`:
 * - sends every `control_request` the installed Desktop can send (`desktop-requests.json`) and one it never sends, and
 *   checks each is answered in the tier the decision table gives it (`supported`, `rewind_files` partial, `noop`,
 *   `unsupported_request`, and `broken_line` for the name no Desktop sends), verifying response shapes and real side
 *   effects;
 * - replays the recorded corpus lifecycle with a clean structural frame diff, and holds that every frame Claude Code
 *   sends Desktop (the contract's `cli_to_app_frames`) is one the translator sends in that replay, or is named in
 *   `acp-cli-frames.json` with when it is sent or why it never is: a frame the translator should send and does not
 *   fails here until it does, or until someone writes down why not.
 *
 * The sweep's `stop_task` is the real one (`_acp-conformance-sweep.ts`): a real shell runs the swept task's command
 * as `agy` would start it, the connection's own stop finds and signals it, and what the sweep holds is what the system
 * then says of that shell.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const CONTRACT_PATH = "fixtures/desktop-cli-protocol/protocol-contract.json";
const CORPUS_PATH = "fixtures/desktop-cli-protocol/desktop-session.corpus.jsonl";
const UNSEEN_FRAMES_PATH = "fixtures/desktop-cli-protocol/acp-cli-frames.json";
const ACP_SOURCE_DIR = "apps/pipe/src/acp";
const CITED_TEST = /[\w.-]+\.test\.ts/gu;
const EXPECTED_APP_SUBTYPES = 62;
const EXPECTED_RESULT_COUNT = 2;
const INSTALLED_REQUESTS: readonly string[] = [...recorded.requests, ...recorded.named_by_variable_requests];

/** The tiers the decision table gives: served (`rewind_files` answers in a tier of its own), done, else refused. */
const ACP_TIERS: RunnerTierSets = {
  supported: new Set(
    DESKTOP_REQUEST_NAMES.filter((name) => name !== "rewind_files" && decisionOf(name).kind === "served"),
  ),
  noop: new Set(DESKTOP_REQUEST_NAMES.filter((name) => decisionOf(name).kind === "nothing-to-do")),
  known: new Set(DESKTOP_REQUEST_NAMES),
};

/** `acp-cli-frames.json`: the contract frames the replay does not send, and the lifecycle states never sent. */
function parseUnseenFrames(raw: unknown): {
  readonly frames: ReadonlyMap<string, unknown>;
  readonly withheldStates: ReadonlyMap<string, unknown>;
} {
  let file: JsonRecord = {};
  if (isJsonRecord(raw)) {
    file = raw;
  }
  return {
    frames: new Map(Object.entries(recordField(file, "frames") ?? {})),
    withheldStates: new Map(Object.entries(recordField(file, "command_lifecycle_withheld") ?? {})),
  };
}

function isStated(text: unknown): text is string {
  return typeof text === "string" && text.trim().length > 0;
}

/**
 * What is wrong with one frame's entry: it says either when the frame is sent, naming a test here that holds it, or
 * why it never is, and not both; an empty reason is no reason.
 */
async function faultOfEntry(key: string, value: unknown): Promise<string | undefined> {
  if (!isJsonRecord(value)) {
    return `${key}: not an object`;
  }
  const { sent, withheld } = value;
  if (isStated(sent) === isStated(withheld)) {
    return `${key}: needs one of a non-empty "sent" or "withheld"`;
  }
  if (!isStated(sent)) {
    return undefined;
  }
  const cited = sent.match(CITED_TEST) ?? [];
  const present = await Promise.all(cited.map((name) => Bun.file(`${ACP_SOURCE_DIR}/${name}`).exists()));
  if (cited.length === 0 || present.includes(false)) {
    return `${key}: "sent" must name tests in ${ACP_SOURCE_DIR} that exist`;
  }
  return undefined;
}

async function faultsOfUnseen(unseen: ReturnType<typeof parseUnseenFrames>): Promise<readonly string[]> {
  const entries = await Promise.all(
    [...unseen.frames.entries()].map(([key, value]) => faultOfEntry(key, value)),
  );
  const states = [...unseen.withheldStates.entries()]
    .filter(([, why]) => !isStated(why))
    .map(([state]) => `${state}: a withheld state needs a non-empty reason`);
  return [...entries.filter((fault) => fault !== undefined), ...states];
}

function isCommandLifecycle(frame: JsonRecord): boolean {
  return stringField(frame, "type") === "command_lifecycle";
}

async function replayCorpus(corpus: readonly RecordedProtocolLine[]): Promise<readonly JsonRecord[]> {
  let forwardMcp: SdkMessageForwarder | undefined;
  let promptCount = 0;
  const secondTurnDone = Promise.withResolvers<AgentAnswer>();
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
  const session = runAgyDesktop({ ...harness.deps, pid: SYNTHETIC_PID }, stdin.iterable);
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

test("the session answers every request the installed Desktop can send in the tier its decision gives", async () => {
  const contract = parseProtocolContract(await Bun.file(CONTRACT_PATH).json());
  expect(contract.appToCliControlRequests).toHaveLength(EXPECTED_APP_SUBTYPES);
  expect(contract.appToCliControlRequests.every((name) => INSTALLED_REQUESTS.includes(name))).toBe(true);

  const sweep = await runAcpTierSweep(INSTALLED_REQUESTS);
  expect(
    REQUIRED_INIT_CAPABILITIES.every(
      (field) => sweep.initPayload !== undefined && field in sweep.initPayload,
    ),
  ).toBe(true);
  // Desktop offers a request behind a feature only when the program declares it: exactly the ones served here.
  expect(sweep.initPayload?.capabilities).toEqual([...DECLARED_FEATURE_NAMES]);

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
  const configured = sweep.agyCalls.filter((call) => call.method === "configure").map((call) => call.params);
  expect(configured).toContainEqual(expect.objectContaining({ model: "gemini-4-argon" }));
  expect(configured).toContainEqual(expect.objectContaining({ effort: "high" }));
  expect(sweep.agyCalls.map((call) => call.method)).toContain("stop");
  expect(stringField(recordField(sweep.invalidWaitingReply, "response"), "subtype")).toBe("error");
  expect(sweep.transcriptLines.some((line) => line.includes('"customTitle":"Conformance Check"'))).toBe(true);
});

test("replays the recorded corpus lifecycle through the AGY adapter and Desktop translator with a clean frame diff", async () => {
  const contract = parseProtocolContract(await Bun.file(CONTRACT_PATH).json());
  const corpus = parseRecordedCorpus(await Bun.file(CORPUS_PATH).text());
  const emitted = await replayCorpus(corpus);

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

  const unseen = parseUnseenFrames(await Bun.file(UNSEEN_FRAMES_PATH).json());
  expect(await faultsOfUnseen(unseen)).toEqual([]);
  const sent = new Set(emittedReport.seenCliFrames);
  // Each frame Claude Code sends Desktop: sent here, or named with when it is sent or why it never is.
  expect(contract.cliToAppFrames.filter((key) => !(sent.has(key) || unseen.frames.has(key)))).toEqual([]);
  // What is named is a contract frame this replay does not send; one named as never sent is not sent.
  expect(
    [...unseen.frames.keys()].filter((key) => sent.has(key) || !contract.cliToAppFrames.includes(key)),
  ).toEqual([]);
  const states = new Set(emitted.filter(isCommandLifecycle).map((frame) => stringField(frame, "state")));
  expect([...states].sort()).toEqual(["queued", "started"]);
  expect([...unseen.withheldStates.keys()].filter((state) => states.has(state))).toEqual([]);
});
