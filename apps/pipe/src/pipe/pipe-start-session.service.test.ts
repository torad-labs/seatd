import { expect, test } from "bun:test";
import { createCcdSessionMgmtFake } from "../acp/_ccd-session-mgmt-fake.ts";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import type { DesktopRecord, DesktopStartSession } from "./pipe-desktop.port.ts";
import { createStartSessionInterceptor } from "./pipe-start-session.service.ts";

/*
 * Behavior tests for native Claude passthrough `start_session` model/effort enforcement in Desktop pipe seats:
 * verifies inline `control_request`/`control_response` interception, synthetic `ccd_session_mgmt` calls being
 * hidden from the child, finalized reply reinsertion, and clean bypass when a translator stands in.
 */

const { isJsonRecord, recordField, stringField, wireObject }: DesktopStartSession =
  pipeBindings.process.desktop.startSession;

const MAX_DRAIN_TICKS = 200;

function testInterceptor(
  options: Omit<Parameters<typeof createStartSessionInterceptor>[0], "bridge">,
): ReturnType<typeof createStartSessionInterceptor> {
  return createStartSessionInterceptor({
    ...options,
    bridge: pipeBindings.process.desktop.startSession,
  });
}

function parseRecord(raw: string): DesktopRecord | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (isJsonRecord(parsed)) {
    return parsed;
  }
  return undefined;
}

function mcpToolNameOf(raw: string): string | undefined {
  const parsed = parseRecord(raw);
  return stringField(recordField(recordField(recordField(parsed, "request"), "message"), "params"), "name");
}

function mcpControlRequest(requestId: string, serverName: string, message: DesktopRecord): string {
  return JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", requestId],
      [
        "request",
        wireObject([
          ["subtype", "mcp_message"],
          ["server_name", serverName],
          ["message", message],
        ]),
      ],
    ]),
  );
}

function mcpControlResponse(requestId: string, text: string): string {
  return JSON.stringify({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      [
        "response",
        wireObject([
          ["mcp_response", { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }],
        ]),
      ],
    ]),
  });
}

function startNativeSessionRequest(requestId: string): string {
  return mcpControlRequest(requestId, "ccd_session", {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: {
      name: "start_session",
      arguments: {
        initiation: "user_asked",
        context: "fresh",
        model: "claude-antigravity--gem-4-neon",
        effort: "high",
        prompt: "Audit seatd",
      },
    },
  });
}

/** Desktop's answer to one synthetic `ccd_session_mgmt` call on a child whose model and effort it keeps. */
function answerMgmtCall(child: { model: string; effort: string }, line: string): string {
  const params = recordField(recordField(recordField(parseRecord(line), "request"), "message"), "params");
  const tool = stringField(params, "name");
  const args = recordField(params, "arguments");
  if (tool === "set_session_model") {
    child.model = stringField(args, "model") ?? child.model;
  }
  if (tool === "set_session_effort") {
    child.effort = stringField(args, "effort") ?? child.effort;
  }
  if (tool === "get_session") {
    return JSON.stringify({ sessionId: "local_child-9", model: child.model, effort: child.effort });
  }
  return "ok";
}

test("enforces model and effort inline on native Claude start_session and hides synthetic calls from child", async () => {
  const sentToDesktop: string[] = [];
  const deliveredToChild: string[] = [];
  let seq = 0;
  const child = { model: "claude-opus-5-5[1m]", effort: "medium" };
  const interceptor = testInterceptor({
    writeToDesktop: (line: string): void => {
      sentToDesktop.push(line);
      const reqId = stringField(parseRecord(line), "request_id") ?? "";
      const replyText = answerMgmtCall(child, line);
      queueMicrotask(() => {
        expect(interceptor.tryInterceptStdin(mcpControlResponse(reqId, replyText))).toBe(true);
      });
    },
    isInitiallyActive: true,
    sleep: () => Promise.resolve(),
    uuid: () => {
      seq += 1;
      return `u-${seq}`;
    },
  });
  interceptor.bindInsert((line: string) => {
    deliveredToChild.push(line);
    return Promise.resolve("written");
  });

  interceptor.onChildLine(startNativeSessionRequest("req-start-1"));
  const wasHeld = interceptor.tryInterceptStdin(
    mcpControlResponse("req-start-1", 'Started session "Audit" (session_id: local_child-9).'),
  );
  expect(wasHeld).toBe(true);
  for (let tick = 0; tick < MAX_DRAIN_TICKS && deliveredToChild.length === 0; tick += 1) {
    await Promise.resolve();
  }

  expect(sentToDesktop.map(mcpToolNameOf)).toEqual([
    "get_session",
    "get_session",
    "set_session_model",
    "set_session_effort",
    "stop_session",
    "get_session",
    "clear_session",
    "send_message",
    "get_session",
  ]);
  expect(deliveredToChild).toHaveLength(1);
  expect(deliveredToChild[0]).toContain("claude-antigravity--gem-4-neon");
  expect(deliveredToChild[0]).toContain('effort from \\"medium\\" to \\"high\\"');
});

test("passes control_response through untouched when inactive (translator standing in) or untracked", () => {
  const sentToDesktop: string[] = [];
  const interceptor = testInterceptor({
    writeToDesktop: (line: string): void => {
      sentToDesktop.push(line);
    },
    isInitiallyActive: false,
  });
  interceptor.bindInsert(() => Promise.resolve("written"));
  interceptor.onChildLine(startNativeSessionRequest("req-acp-1"));
  expect(
    interceptor.tryInterceptStdin(
      mcpControlResponse("req-acp-1", 'Started session "Review" (session_id: local_child-2).'),
    ),
  ).toBe(false);
  expect(sentToDesktop).toHaveLength(0);
});

/** A `control_response` carrying Desktop's whole MCP reply to the call `requestId` asked for. */
function mcpReplyResponse(requestId: string, reply: DesktopRecord | undefined): string {
  return JSON.stringify({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", requestId],
      ["response", wireObject([["mcp_response", reply ?? {}]])],
    ]),
  });
}

function reportTestError(error: unknown): void {
  reportError(error);
}

async function drainUntil(isReady: () => boolean): Promise<void> {
  for (let wait = 0; wait < MAX_DRAIN_TICKS && !isReady(); wait += 1) {
    await Bun.sleep(1);
  }
}

test("a proposal a native Claude parent made is enforced when the user starts its card while the parent is idle", async () => {
  const desktop = createCcdSessionMgmtFake({ actualModel: "claude-opus-5-5[1m]", actualEffort: "medium" });
  let tick: (() => void) | undefined;
  const interceptor = testInterceptor({
    writeToDesktop: (line: string): void => {
      const request = recordField(parseRecord(line), "request");
      const reqId = stringField(parseRecord(line), "request_id") ?? "";
      void desktop
        .forward(stringField(request, "server_name") ?? "", recordField(request, "message") ?? {})
        .then((reply) => interceptor.tryInterceptStdin(mcpReplyResponse(reqId, reply)))
        .catch(reportTestError);
    },
    isInitiallyActive: true,
    sleep: desktop.sleep,
    every: (_milliseconds: number, each: () => void): (() => void) => {
      tick = each;
      return (): void => {
        tick = undefined;
      };
    },
  });
  const deliveredToChild: string[] = [];
  interceptor.bindInsert((line: string) => {
    deliveredToChild.push(line);
    return Promise.resolve("written");
  });
  interceptor.onChildLine(
    mcpControlRequest("req-propose", "ccd_session", {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "start_session",
        arguments: {
          initiation: "own_initiative",
          model: "claude-antigravity--gem-4-neon",
          effort: "high",
          title: "Audit",
          prompt: "Audit seatd",
        },
      },
    }),
  );
  expect(
    interceptor.tryInterceptStdin(
      mcpControlResponse("req-propose", 'Proposed session "Audit" (task_id: task_77).'),
    ),
  ).toBe(true);
  await drainUntil(() => deliveredToChild.length > 0);
  expect(deliveredToChild).toHaveLength(1);

  desktop.link({ sessionId: "local_abc-123", title: "Audit" });
  tick?.();
  await drainUntil(() => desktop.delivered.length > 0);
  expect(desktop.delivered.map((entry) => entry.message)).toEqual(["Audit seatd"]);
  expect(desktop.delivered[0]?.model).toBe("claude-antigravity--gem-4-neon");
  expect(tick).toBeUndefined();
  interceptor.stop();
});
