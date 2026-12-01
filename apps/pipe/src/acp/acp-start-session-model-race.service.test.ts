import { expect, test } from "bun:test";
import { createCcdSessionMgmtFake, textReply } from "./_ccd-session-mgmt-fake.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { isSameModelId, mcpReplyTextOf, sessionConfigFromReply } from "./acp-start-session-model.policy.ts";
import { enforceStartSessionModel } from "./acp-start-session-model.service.ts";

/*
 * The cross-family switch races Desktop's own start of the child: `start_session` answers while the child is still
 * starting, the child's init then names its own model and Desktop delivers the brief, Desktop may then put the child
 * on the requested model itself, which swaps its program and stops the brief, and a `stop_session` ends the turn a
 * moment later. These tests hold that the enforcer changes only a started child whose model held still, clears and
 * resends only after its stop took, repeats the restart while Desktop refuses it as transient or the model reverts,
 * and leaves the child on the requested model with its brief run once there, whichever way Desktop went.
 */

const WRONG_MODEL = "claude-antigravity--gem-4-neon[1m]";
const REQUESTED_MODEL = "claude-haiku-5-5";
const RESTART_BACKOFF_MS = 250;
const REFUSED_SENDS = 2;
const STARTING_READS = 3;
// At the old cadence this many reads keeps the child busy for more than six seconds.
const SLOW_STOP_READS = 45;
const STARTED_REPLY = 'Started session "Research" (session_id: local_abc-123, name: r1).';

function startSessionCall(args: JsonRecord): JsonRecord {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_session", arguments: args } };
}

const USER_ASKED_START: JsonRecord = startSessionCall({
  initiation: "user_asked",
  context: "fresh",
  model: REQUESTED_MODEL,
  prompt: "Research live protocols.",
});

function toolsOf(calls: ReadonlyArray<{ readonly tool: string }>): string[] {
  return calls.map((entry) => entry.tool.replace("ccd_session_mgmt.", ""));
}

function lastModelSet(
  calls: ReadonlyArray<{ readonly tool: string; readonly args: JsonRecord }>,
): string | undefined {
  return stringField(calls.findLast((entry) => entry.tool.endsWith(".set_session_model"))?.args, "model");
}

test("waits for a starting child to start and its model to hold before changing it, then switches it", async () => {
  const fake = createCcdSessionMgmtFake({ actualModel: WRONG_MODEL, startingReads: STARTING_READS });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: USER_ASKED_START,
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  const tools = toolsOf(fake.calls);
  expect(tools.slice(0, tools.indexOf("set_session_model"))).toEqual(
    Array.from({ length: STARTING_READS + 2 }, () => "get_session"),
  );
  expect(lastModelSet(fake.calls)).toBe(REQUESTED_MODEL);
  expect(tools.filter((tool) => tool === "send_message")).toHaveLength(1);
  expect(mcpReplyTextOf(out)).toContain(`switched model from "${WRONG_MODEL}" to "${REQUESTED_MODEL}"`);
});

test("a cross-harness swap can settle after six seconds and still receive its brief once", async () => {
  const fake = createCcdSessionMgmtFake({ actualModel: WRONG_MODEL, runningReadsAfterStop: SLOW_STOP_READS });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: USER_ASKED_START,
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });

  expect(fake.delivered).toEqual([{ model: REQUESTED_MODEL, message: "Research live protocols." }]);
  expect(mcpReplyTextOf(out)).not.toContain("did not stop in time");
});

test("restarts again with a backoff when Desktop refuses the brief as still starting, until it is delivered", async () => {
  const fake = createCcdSessionMgmtFake({ actualModel: WRONG_MODEL, refusedSends: REFUSED_SENDS });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: USER_ASKED_START,
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  const tools = toolsOf(fake.calls);
  expect(tools.filter((tool) => tool === "send_message")).toHaveLength(REFUSED_SENDS + 1);
  expect(tools.filter((tool) => tool === "set_session_model")).toHaveLength(REFUSED_SENDS + 1);
  expect(fake.sleeps.filter((milliseconds) => milliseconds === RESTART_BACKOFF_MS)).toHaveLength(
    REFUSED_SENDS,
  );
  expect(mcpReplyTextOf(out)).toContain("restarted the turn");
  expect(mcpReplyTextOf(out)).not.toContain("restarting the prompt failed");
});

test("switches again when the child's model reverts after the restart, and ends on the requested model", async () => {
  const fake = createCcdSessionMgmtFake({ actualModel: WRONG_MODEL, revertedSends: 1 });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: USER_ASKED_START,
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  const finalRead = await fake.forward("ccd_session_mgmt", {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "get_session", arguments: {} },
  });
  expect(isSameModelId(sessionConfigFromReply(finalRead).model, REQUESTED_MODEL)).toBe(true);
  expect(toolsOf(fake.calls).filter((tool) => tool === "set_session_model")).toHaveLength(2);
  expect(mcpReplyTextOf(out)).toContain("restarted the turn");
});

test("does not repeat a refusal that never clears, and reports it", async () => {
  const fake = createCcdSessionMgmtFake({ actualModel: WRONG_MODEL, shouldFailSetModel: true });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: USER_ASKED_START,
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(toolsOf(fake.calls).filter((tool) => tool === "set_session_model")).toHaveLength(1);
  expect(toolsOf(fake.calls)).not.toContain("stop_session");
  expect(toolsOf(fake.calls)).not.toContain("clear_session");
  expect(mcpReplyTextOf(out)).toContain('Unknown model "bad-model"');
});

test("enforces the model when start_session names no initiation", async () => {
  const fake = createCcdSessionMgmtFake({ actualModel: WRONG_MODEL });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startSessionCall({ context: "fresh", model: REQUESTED_MODEL, prompt: "Research." }),
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(lastModelSet(fake.calls)).toBe(REQUESTED_MODEL);
  expect(mcpReplyTextOf(out)).toContain("restarted the turn");
});

/*
 * What happened on November 24, 2026: a session started from a Fable session with `model:
 * claude-antigravity--gem-4-carbon[1m]` was launched on Fable, its brief began there, and about a second later
 * Desktop applied the requested model itself, which swapped the program and stopped the brief.
 */
const CARBON = "claude-antigravity--gem-4-carbon[1m]";
const FABLE = "claude-fable-5-2[1m]";
const BRIEF = "Review the branch.";

function carbonStart(): JsonRecord {
  return startSessionCall({ initiation: "user_asked", context: "fresh", model: CARBON, prompt: BRIEF });
}

/** The tools called after the last `send_message`: nothing that would stop or clear the brief it sent. */
function afterLastSend(calls: ReadonlyArray<{ readonly tool: string }>): string[] {
  const tools = toolsOf(calls);
  return tools.slice(tools.lastIndexOf("send_message") + 1);
}

test("Desktop puts the child on the requested model itself after the first read: the stopped brief runs again once, there", async () => {
  const fake = createCcdSessionMgmtFake({
    actualModel: FABLE,
    selfApplied: { model: CARBON, afterReads: 1 },
  });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: carbonStart(),
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(fake.delivered).toEqual([{ message: BRIEF, model: CARBON }]);
  expect(toolsOf(fake.calls)).not.toContain("set_session_model");
  expect(afterLastSend(fake.calls)).toEqual(["get_session"]);
  expect(mcpReplyTextOf(out)).toContain("Desktop changed the model");
});

test("Desktop puts the child on the requested model while the enforcer switches it: the brief runs once, there", async () => {
  const fake = createCcdSessionMgmtFake({
    actualModel: FABLE,
    selfApplied: { model: CARBON, afterReads: 2 },
  });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: carbonStart(),
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(fake.delivered).toHaveLength(1);
  expect(fake.delivered[0]?.message).toBe(BRIEF);
  expect(isSameModelId(fake.delivered[0]?.model, CARBON)).toBe(true);
  expect(afterLastSend(fake.calls)).toEqual(["get_session"]);
  expect(mcpReplyTextOf(out)).toContain("restarted the turn");
});

test("a child Desktop launched on the requested model is left alone, its brief untouched", async () => {
  const fake = createCcdSessionMgmtFake({ actualModel: CARBON, startingReads: STARTING_READS });
  const reply = textReply(STARTED_REPLY);
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: carbonStart(),
    reply,
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(out).toBe(reply);
  expect(fake.delivered).toEqual([]);
  expect(new Set(toolsOf(fake.calls))).toEqual(new Set(["get_session"]));
});

test("Desktop puts the child on the requested model as its start ends: the brief the swap stopped runs again once", async () => {
  const fake = createCcdSessionMgmtFake({
    actualModel: FABLE,
    startingReads: 1,
    selfApplied: { model: CARBON, afterReads: 1 },
  });
  await enforceStartSessionModel({
    serverName: "ccd_session",
    message: carbonStart(),
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(fake.delivered).toEqual([{ message: BRIEF, model: CARBON }]);
  expect(toolsOf(fake.calls)).not.toContain("set_session_model");
  expect(toolsOf(fake.calls)).toContain("list_events");
});

test("Desktop puts the child on the requested model before its brief: the brief runs on, untouched", async () => {
  const fake = createCcdSessionMgmtFake({
    actualModel: FABLE,
    startingReads: 2,
    selfApplied: { model: CARBON, afterReads: 1, isBeforeBrief: true },
  });
  const reply = textReply(STARTED_REPLY);
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: carbonStart(),
    reply,
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(out).toBe(reply);
  expect(fake.delivered).toEqual([]);
  expect(new Set(toolsOf(fake.calls))).toEqual(new Set(["get_session"]));
});

/** How many `get_session` reads the enforcer may spend on a child it leaves alone: the start, and two to settle. */
const LEFT_ALONE_READS = 5;
/** The most the enforcer may wait on such a child, in all: its reads, not a wait on the brief's turn. */
const LEFT_ALONE_WAIT_MS = 1000;

test("a child Desktop moved before its brief is left alone at once, with no wait on its turn", async () => {
  const fake = createCcdSessionMgmtFake({
    actualModel: FABLE,
    startingReads: 2,
    selfApplied: { model: CARBON, afterReads: 1, isBeforeBrief: true },
  });
  await enforceStartSessionModel({
    serverName: "ccd_session",
    message: carbonStart(),
    reply: textReply(STARTED_REPLY),
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(toolsOf(fake.calls).length).toBeLessThanOrEqual(LEFT_ALONE_READS);
  expect(fake.sleeps.reduce((total, milliseconds) => total + milliseconds, 0)).toBeLessThan(
    LEFT_ALONE_WAIT_MS,
  );
});

test("a child Desktop moved before its brief, which answered it fast, keeps its turn: nothing cleared or sent", async () => {
  const fake = createCcdSessionMgmtFake({
    actualModel: FABLE,
    startingReads: 1,
    selfApplied: { model: CARBON, afterReads: 1, isBeforeBrief: true },
    briefReply: "The branch is clean.",
  });
  const reply = textReply(STARTED_REPLY);
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: carbonStart(),
    reply,
    forward: fake.forward,
    sleep: fake.sleep,
  });
  expect(out).toBe(reply);
  expect(fake.delivered).toEqual([]);
  expect(toolsOf(fake.calls)).not.toContain("clear_session");
  expect(toolsOf(fake.calls)).not.toContain("stop_session");
  expect(toolsOf(fake.calls)).toContain("list_events");
});
