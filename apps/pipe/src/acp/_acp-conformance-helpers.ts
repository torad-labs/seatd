import {
  createFakeAgy,
  type LineStream,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Shared scripted `agy` responder and Desktop wire helpers for `acp-protocol-conformance.integration.test.ts`.
 */

const PERM_RPC_ID = 77;

function requestBodyForSubtype(
  subtype: string,
  options?: { readonly model?: string; readonly taskId?: string },
): JsonRecord {
  if (subtype === "set_model") {
    return { subtype, model: options?.model ?? "claude-antigravity--gem-4-argon" };
  }
  if (subtype === "set_permission_mode") {
    return { subtype, mode: "acceptEdits" };
  }
  if (subtype === "cancel_async_message") {
    return wireObject([
      ["subtype", subtype],
      ["message_uuid", "msg-none"],
    ]);
  }
  if (subtype === "stop_task") {
    return wireObject([
      ["subtype", subtype],
      ["task_id", options?.taskId ?? "task-live-1"],
    ]);
  }
  if (subtype === "update_queued_message") {
    return wireObject([
      ["subtype", subtype],
      ["message_uuid", "msg-none"],
      ["priority", "now"],
    ]);
  }
  if (subtype === "background_tasks") {
    return wireObject([
      ["subtype", subtype],
      ["tool_use_id", "toolu-none"],
    ]);
  }
  if (subtype === "set_message_waiting") {
    return { subtype, waiting: true };
  }
  if (subtype === "rename_session") {
    return { subtype, title: "Conformance Check" };
  }
  if (subtype === "mcp_set_servers") {
    return { subtype, servers: {} };
  }
  if (subtype === "apply_flag_settings") {
    // As Desktop pushes an effort: with the session's Ultracode setting beside it.
    return { subtype, settings: { effortLevel: "high", ultracode: false } };
  }
  return { subtype };
}

function frameSummaryOf(frame: JsonRecord): string {
  const type = stringField(frame, "type") ?? "unknown";
  if (type === "system") {
    const subtype = stringField(frame, "subtype") ?? "";
    const state = stringField(frame, "state");
    if (state !== undefined) {
      return `system/${subtype}:${state}`;
    }
    return `system/${subtype}`;
  }
  if (type === "control_response") {
    const resp = recordField(frame, "response");
    return `control_response:${stringField(resp, "request_id") ?? ""}:${stringField(resp, "subtype") ?? ""}`;
  }
  if (type === "control_request") {
    const req = recordField(frame, "request");
    return `control_request:${stringField(req, "subtype") ?? ""}`;
  }
  if (type === "result") {
    return `result:${stringField(frame, "subtype") ?? ""}`;
  }
  return type;
}

function findCliControl(emitted: readonly JsonRecord[], subtype: string): JsonRecord | undefined {
  return emitted.find(
    (line) =>
      stringField(line, "type") === "control_request" &&
      stringField(recordField(line, "request"), "subtype") === subtype,
  );
}

async function answerCliControl(
  harness: SessionHarness,
  stdin: LineStream,
  subtype: string,
  responseBody: JsonRecord,
): Promise<void> {
  await waitUntil(() => findCliControl(harness.emitted, subtype) !== undefined);
  const req = findCliControl(harness.emitted, subtype);
  stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", stringField(req, "request_id") ?? ""],
      ["response", responseBody],
    ]),
  });
}

function buildReplayAgy(options: {
  getHarness(): SessionHarness;
  getForward(): SdkMessageForwarder | undefined;
  readonly secondTurnDone: PromiseWithResolvers<AcpAnswer>;
  onPrompt(count: number): void;
}): ReturnType<typeof createFakeAgy> {
  let promptCount = 0;
  return createFakeAgy(async (method: string, _params: JsonRecord, fake): Promise<AcpAnswer> => {
    if (method === "initialize") {
      return { kind: "result", result: { agentCapabilities: {} } };
    }
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    promptCount += 1;
    options.onPrompt(promptCount);
    if (promptCount > 1) {
      return await options.secondTurnDone.promise;
    }
    fake.emit({
      jsonrpc: "2.0",
      id: PERM_RPC_ID,
      method: "session/request_permission",
      params: {
        toolCall: {
          toolCallId: "toolu-1",
          title: "Run git status",
          kind: "execute",
          rawInput: { command: "git status -s" },
        },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
      },
    });
    await waitUntil(() => findCliControl(options.getHarness().emitted, "can_use_tool") !== undefined);
    const forward = options.getForward();
    if (forward !== undefined) {
      await Promise.resolve(
        forward("ccd_turn", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "update_plan", arguments: { advance: true } },
        }),
      );
    }
    fake.emit(
      updateEnvelope({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Working tree is clean and the plan is updated." },
      }),
    );
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
}

function requireFrame(frame: JsonRecord | undefined, label: string): JsonRecord {
  if (frame === undefined) {
    throw new Error(`Expected corpus frame missing: ${label}`);
  }
  return frame;
}

function appFramesOf(corpus: readonly { readonly dir: string; readonly frame?: unknown }[]): {
  findControl(subtype: string): JsonRecord;
  readonly users: readonly JsonRecord[];
} {
  const frames: JsonRecord[] = [];
  for (const entry of corpus) {
    if (entry.dir === "app->cli" && isJsonRecord(entry.frame)) {
      frames.push(entry.frame);
    }
  }
  return {
    findControl: (subtype: string): JsonRecord =>
      requireFrame(
        frames.find((frame) => stringField(recordField(frame, "request"), "subtype") === subtype),
        subtype,
      ),
    users: frames.filter((frame) => stringField(frame, "type") === "user"),
  };
}

function lifecycleMilestonesOf(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .map(frameSummaryOf)
    .filter(
      (summary) =>
        summary.startsWith("control_response:") ||
        summary.startsWith("control_request:") ||
        summary === "system/init" ||
        summary.startsWith("system/session_state_changed:") ||
        summary.startsWith("result:"),
    );
}

export {
  answerCliControl,
  appFramesOf,
  buildReplayAgy,
  findCliControl,
  frameSummaryOf,
  lifecycleMilestonesOf,
  requestBodyForSubtype,
  requireFrame,
};
