import { expect, test } from "bun:test";
import { textReply } from "./_ccd-session-mgmt-fake.ts";
import type { JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { mcpReplyTextOf } from "./acp-start-session-model.policy.ts";
import { enforceStartSessionModel } from "./acp-start-session-model.service.ts";

/*
 * Verifies `enforceStartSessionModel` refuses to inject a duplicate brief when `stop_session` fails,
 * when the initial turn never stops within the stop poll bound, or when `clear_session` fails.
 */

const WRONG_MODEL = "claude-antigravity--gem-4-neon[1m]";
const REQUESTED_MODEL = "claude-haiku-5-5";
const STARTED_REPLY = 'Started session "Research" (session_id: local_abc-123, name: r1).';

function startCall(): JsonRecord {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "start_session",
      arguments: {
        initiation: "user_asked",
        context: "fresh",
        model: REQUESTED_MODEL,
        prompt: "Do the work.",
      },
    },
  };
}

interface ScriptedState {
  isRunning: boolean;
  model: string;
}

function answerTool(
  tool: string,
  args: JsonRecord,
  state: ScriptedState,
  options: {
    readonly shouldFailStop?: boolean;
    readonly shouldNeverStop?: boolean;
    readonly shouldFailClear?: boolean;
  },
): JsonRecord {
  if (tool === "get_session") {
    return textReply(
      JSON.stringify({ sessionId: "local_abc-123", isRunning: state.isRunning, model: state.model }),
    );
  }
  if (tool === "set_session_model") {
    state.model = stringField(args, "model") ?? state.model;
    return textReply("ok");
  }
  if (tool === "stop_session") {
    if (options.shouldFailStop === true) {
      return textReply("cannot stop session", true);
    }
    state.isRunning = options.shouldNeverStop === true;
    return textReply("stopped");
  }
  if (tool === "clear_session" && options.shouldFailClear === true) {
    return textReply("cannot clear session", true);
  }
  return textReply("ok");
}

function scriptedForwarder(options: {
  readonly shouldFailStop?: boolean;
  readonly shouldNeverStop?: boolean;
  readonly shouldFailClear?: boolean;
}): { readonly calls: string[]; readonly forward: SdkMessageForwarder } {
  const calls: string[] = [];
  const state: ScriptedState = { isRunning: true, model: WRONG_MODEL };
  const forward: SdkMessageForwarder = (_serverName: string, message: JsonRecord) => {
    const params = recordField(message, "params") ?? {};
    const tool = stringField(params, "name") ?? "";
    calls.push(tool);
    return Promise.resolve(answerTool(tool, recordField(params, "arguments") ?? {}, state, options));
  };
  return { calls, forward };
}

test("does not clear or resend a duplicate brief when stop_session returns an MCP error", async () => {
  const { calls, forward } = scriptedForwarder({ shouldFailStop: true });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startCall(),
    reply: textReply(STARTED_REPLY),
    forward,
    sleep: (): Promise<void> => Promise.resolve(),
  });

  expect(calls).toContain("stop_session");
  expect(calls).not.toContain("clear_session");
  expect(calls).not.toContain("send_message");
  expect(mcpReplyTextOf(out)).toContain("stop_session failed");
});

test("does not clear or resend a duplicate brief when the initial turn never stops", async () => {
  const { calls, forward } = scriptedForwarder({ shouldNeverStop: true });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startCall(),
    reply: textReply(STARTED_REPLY),
    forward,
    sleep: (): Promise<void> => Promise.resolve(),
  });

  expect(calls).toContain("stop_session");
  expect(calls).not.toContain("clear_session");
  expect(calls).not.toContain("send_message");
  expect(mcpReplyTextOf(out)).toContain("did not stop in time");
});

test("does not resend a duplicate brief when clear_session returns an MCP error", async () => {
  const { calls, forward } = scriptedForwarder({ shouldFailClear: true });
  const out = await enforceStartSessionModel({
    serverName: "ccd_session",
    message: startCall(),
    reply: textReply(STARTED_REPLY),
    forward,
    sleep: (): Promise<void> => Promise.resolve(),
  });

  expect(calls).toContain("clear_session");
  expect(calls).not.toContain("send_message");
  expect(mcpReplyTextOf(out)).toContain("clear_session failed");
});
