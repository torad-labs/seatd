import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  parsedRecord,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import type { AcpSessionMapping, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Outcome 3 tests for `seatd-pipe --acp`: mid-session `--resume` transcript handoff when `agy` opens a fresh
 * session, replayed `initialize`/`set_model`, and clean refusal of non-prefix `set_model`. On a cold handoff (refused
 * resume, then `session/new`) and a warm one alike, Desktop's `appendSystemPrompt` reaches `agy` in its brief.
 */

const NOT_FOUND_CODE = -32_004;
/** Desktop's own appendSystemPrompt, which agy is given whole in the session's brief. */
const COLD_DESKTOP_APPEND = "Desktop-only cold-handoff rule lambda-77.";
const EXPECTED_TRANSCRIPT_LINES = 2;

/** `agy` that knows only the session it opens; with `hasNativeAppend` it takes the system-prompt append in `_meta`. */
function createHandoffAgy(
  promptInputs: JsonRecord[],
  options?: { readonly hasNativeAppend: boolean },
): FakeAgy {
  let hello: JsonRecord = {};
  if (options?.hasNativeAppend === true) {
    hello = { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } };
  }
  return createFakeAgy(async (method, params, self) => {
    if (method === "initialize") {
      return { kind: "result", result: hello };
    }
    if (method === "session/resume" && params.sessionId !== ROSTER_RESULT.sessionId) {
      return { kind: "refused", code: NOT_FOUND_CODE, message: "session not found" };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      promptInputs.push(params);
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } }),
      );
      await Promise.resolve();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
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

test("Outcome 3: prepends transcript handoff inline onto user prompt, answers set_model, and refuses non-prefix set_model", async () => {
  const promptInputs: JsonRecord[] = [];
  const agy = createHandoffAgy(promptInputs);
  const harness = createSessionHarness({
    argv: ["--resume=claude-sess-99", "--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscript: COLD_PRIOR_TRANSCRIPT,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_turn"],
      appendSystemPrompt: COLD_DESKTOP_APPEND,
    }),
  );
  stdin.push(controlLine("swap-gem", { subtype: "set_model", model: "claude-antigravity--gem-4-argon[1m]" }));
  stdin.push({ type: "user", uuid: "u-after", message: { role: "user", content: "Continue please" } });
  stdin.push(controlLine("swap-claude", { subtype: "set_model", model: "claude-sonnet-4-6" }));
  stdin.push(controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["ccd_turn", "ccd_view"] }));
  stdin.end();
  await running;

  expect(agy.calls.map((call) => call.method)).toContain("session/new");
  expect(agy.calls.filter((call) => call.method === "session/resume")).toHaveLength(2);
  expect(findControlReply(harness.emitted, "set-1")).toMatchObject({ response: { subtype: "success" } });
  // This agy takes no appended system prompt, so the brief, Desktop's prompt in it, rides the first prompt.
  expect(JSON.stringify(promptInputs[0])).toContain("<bridge_instructions>");
  expect(JSON.stringify(promptInputs[0])).toContain(COLD_DESKTOP_APPEND);
  expect(promptInputs).toHaveLength(1);
  expect(JSON.stringify(promptInputs[0])).toContain("We are debugging seatd.");
  expect(JSON.stringify(promptInputs[0])).toContain("Continue please");
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(1);
  expect(harness.transcriptLines).toHaveLength(EXPECTED_TRANSCRIPT_LINES);
  expect(stringField(parsedRecord(harness.transcriptLines[0]), "parentUuid")).toBe("prior-a1");
  const modelCalls = agy.calls.filter(
    (call) => call.method === "session/set_config_option" && call.params.configId === "model",
  );
  expect(modelCalls.map((call) => call.params.value)).toEqual(["gemini-4-neon", "gemini-4-argon"]);
  expect(findControlReply(harness.emitted, "swap-claude")).toMatchObject({
    type: "control_response",
    response: wireObject([
      ["subtype", "error"],
      ["request_id", "swap-claude"],
    ]),
  });
});

test("a cold handoff with native append gives agy the brief on a resume of the new session, and again when servers change", async () => {
  const promptInputs: JsonRecord[] = [];
  const agy = createHandoffAgy(promptInputs, { hasNativeAppend: true });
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
  stdin.push(controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["ccd_turn", "ccd_view"] }));
  stdin.end();
  await running;

  const appendsOf = (method: string): (string | undefined)[] =>
    agy.calls
      .filter((call) => call.method === method)
      .map((call) => {
        const meta = recordField(call.params, "_meta");
        return stringField(recordField(recordField(meta, "antigravity"), "systemPrompt"), "append");
      });
  // An append given at session/new is kept for good, so the new session has none and is briefed on a resume.
  expect(appendsOf("session/new")).toEqual([undefined]);
  const [refused, briefed, refreshed] = appendsOf("session/resume");
  expect(refused).toContain(COLD_DESKTOP_APPEND);
  expect(briefed).toContain(COLD_DESKTOP_APPEND);
  expect(briefed).not.toContain("### Server `ccd_view`");
  expect(refreshed).toContain(COLD_DESKTOP_APPEND);
  expect(refreshed).toContain("### Server `ccd_view`");
  expect(findControlReply(harness.emitted, "set-1")).toMatchObject({ response: { subtype: "success" } });
  expect(JSON.stringify(promptInputs[0])).not.toContain("<bridge_instructions>");
  expect(JSON.stringify(promptInputs[0])).not.toContain("lambda-77");
  expect(JSON.stringify(promptInputs[0])).toContain("We are debugging seatd.");
});

function createWarmResumeAgy(prompts: JsonRecord[]): FakeAgy {
  return createFakeAgy((method, params) => {
    if (method === "initialize") {
      return {
        kind: "result",
        result: {
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        },
      };
    }
    if (method === "session/resume") {
      return {
        kind: "result",
        result: { ...ROSTER_RESULT, sessionId: stringField(params, "sessionId") ?? "" },
      };
    }
    if (method === "session/prompt") {
      prompts.push(params);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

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

test("resumes warm agy session via sessionMap and sends only delta turns added after lastSyncedUuid", async () => {
  const prompts: JsonRecord[] = [];
  const agy = createWarmResumeAgy(prompts);
  const initialMappings = new Map<string, AcpSessionMapping>([
    ["claude-sess-7", { agySessionId: "agy-warm-99", lastSyncedUuid: "a-old" }],
  ]);
  const harness = createSessionHarness({
    argv: ["--resume=claude-sess-7", "--model=claude-antigravity--gem-4-neon"],
    agy,
    existingTranscript: WARM_RESUME_TRANSCRIPT,
    initialMappings,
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

  const resumeCall = agy.calls.find((call) => call.method === "session/resume");
  expect(resumeCall?.params.sessionId).toBe("agy-warm-99");
  // A resume that carried no append would clear the one agy held, so a warm resume carries the whole brief.
  expect(JSON.stringify(recordField(resumeCall?.params, "_meta"))).toContain(
    "Desktop-only resume rule kappa-93.",
  );
  expect(agy.calls.filter((call) => call.method === "session/resume")).toHaveLength(1);
  expect(agy.calls.some((call) => call.method === "session/new")).toBe(false);
  expect(prompts).toHaveLength(1);
  expect(JSON.stringify(prompts[0])).toContain("Claude middle turn");
  expect(JSON.stringify(prompts[0])).toContain("Back on Gemini");
  expect(JSON.stringify(prompts[0])).not.toContain("Old Gemini turn");
  expect(JSON.stringify(prompts[0])).not.toContain("<bridge_instructions>");
  expect(harness.sessionMappings.get("claude-sess-7")).toEqual({
    agySessionId: "agy-warm-99",
    lastSyncedUuid: "u-new",
  });
});
