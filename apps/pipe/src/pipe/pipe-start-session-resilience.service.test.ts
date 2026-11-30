import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import type { DesktopRecord, DesktopStartSession } from "./pipe-desktop.port.ts";
import type { Registration } from "./pipe-run.types.ts";
import {
  createRegistrationStartSessionInterceptor,
  createStartSessionInterceptor,
} from "./pipe-start-session.service.ts";

/*
 * Resilience tests for `pipe-start-session.service.ts`: bounded timeout on hung Desktop synthetic RPCs
 * (so native Claude is never permanently wedged), stale child generation rejection across model swaps,
 * and deferring `setActive` until swap completion instead of flipping eagerly on `set_model`.
 */

const { wireObject }: DesktopStartSession = pipeBindings.process.desktop.startSession;
const SHORT_TIMEOUT_MS = 20;
const WAIT_MS = 60;

function mcpControlRequest(requestId: string): string {
  return JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", requestId],
      [
        "request",
        wireObject([
          ["subtype", "mcp_message"],
          ["server_name", "ccd_session"],
          [
            "message",
            {
              jsonrpc: "2.0",
              id: 7,
              method: "tools/call",
              params: {
                name: "start_session",
                arguments: {
                  initiation: "user_asked",
                  context: "fresh",
                  model: "claude-antigravity--gem-4-neon",
                  effort: "high",
                  prompt: "Audit",
                },
              },
            },
          ],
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
          ["mcp_response", { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text }] } }],
        ]),
      ],
    ]),
  });
}

test("times out a hung Desktop RPC and forwards the original start_session reply instead of wedging Claude", async () => {
  const delivered: string[] = [];
  const errors: string[] = [];
  const interceptor = createStartSessionInterceptor({
    bridge: pipeBindings.process.desktop.startSession,
    writeToDesktop: (): void => undefined,
    onError: (line: string): void => {
      errors.push(line);
    },
    isInitiallyActive: true,
    syntheticCallTimeoutMs: SHORT_TIMEOUT_MS,
    enforcementTimeoutMs: SHORT_TIMEOUT_MS,
  });
  interceptor.bindInsert((line: string) => {
    delivered.push(line);
    return Promise.resolve("written");
  });

  const originalReply = mcpControlResponse("req-hung-1", 'Started session "Audit" (session_id: local_c1).');
  interceptor.onChildLine(mcpControlRequest("req-hung-1"));
  expect(interceptor.tryInterceptStdin(originalReply)).toBe(true);
  await Bun.sleep(WAIT_MS);
  interceptor.stop();

  expect(delivered).toEqual([originalReply]);
  expect(errors.some((line) => line.includes("timed out"))).toBe(true);
});

test("drops an in-flight start_session reply when a child swap advances the generation", async () => {
  const delivered: string[] = [];
  const pendingEnforce = Promise.withResolvers<DesktopRecord>();
  const customBridge: DesktopStartSession = {
    ...pipeBindings.process.desktop.startSession,
    createStartSessionEnforcer: () => ({
      afterCall: (): Promise<DesktopRecord> => pendingEnforce.promise,
      close: (): void => undefined,
    }),
  };
  const interceptor = createStartSessionInterceptor({
    bridge: customBridge,
    writeToDesktop: (): void => undefined,
    isInitiallyActive: true,
    enforcementTimeoutMs: 5000,
  });
  interceptor.bindInsert((line: string, isCurrent?: () => boolean) => {
    if (isCurrent?.() === false) {
      return Promise.resolve("replaced");
    }
    delivered.push(line);
    return Promise.resolve("written");
  });

  interceptor.onChildLine(mcpControlRequest("req-gen-1"));
  expect(
    interceptor.tryInterceptStdin(
      mcpControlResponse("req-gen-1", 'Started session "Audit" (session_id: local_c2).'),
    ),
  ).toBe(true);

  // Swap completes before enforcement settles, advancing the generation.
  interceptor.setActive(true);
  pendingEnforce.resolve({
    jsonrpc: "2.0",
    id: 7,
    result: { content: [{ type: "text", text: "enforced" }] },
  });
  await Bun.sleep(SHORT_TIMEOUT_MS);
  interceptor.stop();

  expect(delivered).toEqual([]);
});

test("does not eagerly deactivate on set_model stdin before swap completion", () => {
  const registration: Registration = {
    plan: {
      seat: "desk",
      token: "tok",
      argv: ["/opt/claude"],
      env: {},
      scope: undefined,
      modelSwitch: {
        prefix: "claude-antigravity--",
        translator: "/opt/seatd-pipe",
        translatorArgs: ["--acp"],
        standInFlag: "--stands-in-for",
      },
    },
    executable: "/opt/claude",
    args: ["--input-format", "stream-json"],
    group: undefined,
    root: undefined,
    hostSession: "local_host",
    client: undefined,
    pid: 100,
    isDone: false,
    isOutageSaid: false,
    hasReplaced: false,
  };
  const interceptor = createRegistrationStartSessionInterceptor(registration, {
    bridge: pipeBindings.process.desktop.startSession,
    writeToDesktop: (): void => undefined,
  });
  interceptor.bindInsert(() => Promise.resolve("written"));

  // Seeing set_model on stdin alone must NOT flip isActive before the swap commits.
  const setTranslator =
    '{"type":"control_request","request_id":"m1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
  expect(interceptor.tryInterceptStdin(setTranslator)).toBe(false);

  // Native start_session calls remain intercepted until setActive(false) is called on actual swap commit.
  interceptor.onChildLine(mcpControlRequest("req-still-active"));
  expect(
    interceptor.tryInterceptStdin(
      mcpControlResponse("req-still-active", 'Started session "Audit" (session_id: local_c3).'),
    ),
  ).toBe(true);
  interceptor.stop();
});
