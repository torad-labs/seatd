import { expect, test } from "bun:test";
import { askedOf, turnResults } from "./_acp-config-scene.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionMapping, JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A Desktop conversation handed to `agy` at a model switch, cold (`agy` never had it: a new conversation, told all of
 * it) and warm (`agy` had it before: its own conversation, told what was added since). What was said before is told to
 * `agy` as context beside the person's message, never as the person's words: `agy` keeps those whole in each summary it
 * makes as it compacts, so a history among them would push its own summary out. Desktop's `appendSystemPrompt` reaches
 * `agy` in its brief either way.
 */

/** Desktop's own appendSystemPrompt, which agy is given whole in the session's brief. */
const COLD_DESKTOP_APPEND = "Desktop-only cold-handoff rule lambda-77.";
const EXPECTED_TRANSCRIPT_LINES = 2;

/** An `agy` that answers every message; it has each conversation it is asked for. */
function answeringAgy(): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "prompt") {
      self.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } }));
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
}

/** What `agy` was given with each message: the person's blocks, and what it was told beside them. */
function promptsOf(agy: FakeAgy): readonly JsonRecord[] {
  return agy.calls.filter((call) => call.method === "prompt").map((call) => call.params);
}

const COLD_PRIOR_TRANSCRIPT = [
  JSON.stringify({
    type: "user",
    uuid: "prior-u1",
    parentUuid: null,
    message: { role: "user", content: "We are debugging seatd." },
  }),
  JSON.stringify({
    type: "assistant",
    uuid: "prior-a1",
    parentUuid: "prior-u1",
    message: { role: "assistant", content: [{ type: "text", text: "Checking seatd-pipe." }] },
  }),
].join("\n");

test("a cold handoff tells agy the conversation so far, takes agy's own models and refuses any other", async () => {
  const agy = answeringAgy();
  const harness = createSessionHarness({
    argv: ["--resume=claude-sess-99", "--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscript: COLD_PRIOR_TRANSCRIPT,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("swap-gem", { subtype: "set_model", model: "claude-antigravity--gem-4-argon[1m]" }));
  stdin.push({ type: "user", uuid: "u-after", message: { role: "user", content: "Continue please" } });
  stdin.push(controlLine("swap-claude", { subtype: "set_model", model: "claude-sonnet-4-6" }));
  stdin.end();
  await running;

  expect(agy.calls.some((call) => call.method === "reopen")).toBe(false);
  expect(promptsOf(agy)).toHaveLength(1);
  expect(JSON.stringify(promptsOf(agy)[0]?.context)).toContain("We are debugging seatd.");
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(1);
  expect(harness.transcriptLines).toHaveLength(EXPECTED_TRANSCRIPT_LINES);
  expect(stringField(parsedRecord(harness.transcriptLines[0]), "parentUuid")).toBe("prior-a1");
  expect(askedOf(agy, "model")).toEqual(["gemini-4-neon", "gemini-4-argon"]);
  expect(findControlReply(harness.emitted, "swap-claude")).toMatchObject({
    type: "control_response",
    response: wireObject([
      ["subtype", "error"],
      ["request_id", "swap-claude"],
    ]),
  });
});

test("a cold handoff gives agy the brief, never with the message, and again with the message after a server change", async () => {
  const agy = answeringAgy();
  const harness = createSessionHarness({
    argv: ["--resume=claude-sess-99", "--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscript: COLD_PRIOR_TRANSCRIPT,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  const init = {
    subtype: "initialize",
    sdkMcpServers: ["ccd_turn"],
    appendSystemPrompt: COLD_DESKTOP_APPEND,
  };
  stdin.push(controlLine("init-1", init));
  stdin.push({ type: "user", uuid: "u-after", message: { role: "user", content: "Continue please" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "the first turn over");
  stdin.push(controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["ccd_turn", "ccd_view"] }));
  stdin.push({ type: "user", uuid: "u-more", message: { role: "user", content: "And now?" } });
  stdin.end();
  await running;

  const [briefed] = agy.briefs;
  expect(briefed).toContain(COLD_DESKTOP_APPEND);
  expect(briefed).not.toContain("### Server `ccd_view`");
  const refreshed = agy.briefs.at(-1);
  expect(refreshed).toContain(COLD_DESKTOP_APPEND);
  expect(refreshed).toContain("### Server `ccd_view`");
  expect(findControlReply(harness.emitted, "set-1")).toMatchObject({ response: { subtype: "success" } });
  expect(JSON.stringify(promptsOf(agy))).not.toContain("lambda-77");
  expect(JSON.stringify(promptsOf(agy)[0]?.context)).toContain("We are debugging seatd.");
});

const WARM_RESUME_TRANSCRIPT = [
  JSON.stringify({ type: "user", uuid: "u-old", message: { role: "user", content: "Old Gemini turn" } }),
  JSON.stringify({
    type: "assistant",
    uuid: "a-old",
    message: { role: "assistant", content: [{ type: "text", text: "Old Gemini answer" }] },
  }),
  JSON.stringify({
    type: "user",
    uuid: "u-claude",
    message: { role: "user", content: "Claude middle turn" },
  }),
  JSON.stringify({
    type: "assistant",
    uuid: "a-claude",
    message: { role: "assistant", content: [{ type: "text", text: "Claude middle answer" }] },
  }),
].join("\n");

/** `agy` had the conversation up to `a-old`, and Claude answered in it since. */
const WARM_MAPPINGS: ReadonlyMap<string, AcpSessionMapping> = new Map([
  ["claude-sess-7", { agySessionId: "agy-warm-99", lastSyncedUuid: "a-old", hasPinnedServers: false }],
]);

test("resumes warm agy session via sessionMap and tells only the turns added after lastSyncedUuid", async () => {
  const agy = answeringAgy();
  const harness = createSessionHarness({
    argv: ["--resume=claude-sess-7", "--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscript: WARM_RESUME_TRANSCRIPT,
    initialMappings: WARM_MAPPINGS,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_turn"],
      appendSystemPrompt: "Desktop-only resume rule kappa-93.",
    }),
  );
  stdin.push({ type: "user", uuid: "u-new", message: { role: "user", content: "Back on Gemini" } });
  stdin.end();
  await running;

  const opens = agy.calls.filter((call) => call.method === "reopen" || call.method === "open");
  expect(opens.map((call) => [call.method, call.params.sessionId])).toEqual([["reopen", "agy-warm-99"]]);
  expect(agy.briefs[0]).toContain("Desktop-only resume rule kappa-93.");
  expect(promptsOf(agy)).toHaveLength(1);
  const context = JSON.stringify(promptsOf(agy)[0]?.context);
  expect(context).toContain("Claude middle turn");
  expect(context).not.toContain("Old Gemini turn");
  expect(harness.sessionMappings.get("claude-sess-7")).toEqual({
    agySessionId: "agy-warm-99",
    lastSyncedUuid: stringField(parsedRecord(harness.transcriptLines.at(-1)), "uuid") ?? "no line written",
    hasPinnedServers: false,
  });
});

test("at a cold or warm handoff what was said before is agy's context once, and never the person's words", async () => {
  for (const [kind, resume, existingTranscript, history] of [
    ["cold", "claude-sess-99", COLD_PRIOR_TRANSCRIPT, "We are debugging seatd."],
    ["warm", "claude-sess-7", WARM_RESUME_TRANSCRIPT, "Claude middle turn"],
  ] as const) {
    const agy = answeringAgy();
    const harness = createSessionHarness({
      argv: [`--resume=${resume}`, "--model=claude-antigravity--gem-4-neon"],
      agy,
      existingTranscript,
      initialMappings: WARM_MAPPINGS,
    });
    const stdin = createLineStream();
    const running = runAcpSession(harness.deps, stdin.iterable);
    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Continue please" } });
    await waitUntil(() => turnResults(harness.emitted).length === 1);
    stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "And then?" } });
    stdin.end();
    await running;

    const [first, second] = promptsOf(agy);
    expect(first?.prompt, kind).toEqual([{ type: "text", text: "Continue please" }]);
    expect(first?.context, kind).toEqual([expect.stringContaining(history)]);
    expect(second?.prompt, kind).toEqual([{ type: "text", text: "And then?" }]);
    expect(second?.context, kind).toEqual([]);
  }
});
