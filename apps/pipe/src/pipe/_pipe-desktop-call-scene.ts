import { isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import {
  createPipeControl,
  type PipeControlOptions,
  type PipeControlRunner,
} from "./pipe-control.service.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";

/* A pipe control that calls Desktop in tests: what the launcher sent it, and the reply it writes back. */

interface DesktopCallScene {
  readonly control: PipeControlRunner;
  readonly interceptor: DesktopCalls;
  readonly toDesktop: string[];
  readonly errors: string[];
}

/** Calls are numbered (`u-1`, `u-2`), so that a late answer to one is told from the answer to the next. */
function desktopCallScene(
  options?: Pick<PipeControlOptions, "relay" | "desktopTimeoutMs" | "timer">,
): DesktopCallScene {
  const toDesktop: string[] = [];
  const errors: string[] = [];
  let calls = 0;
  const interceptor = createDesktopCalls({
    onError: (message: string): number => errors.push(message),
    writeToDesktop: (line: string): number => toDesktop.push(line),
    uuid: (): string => {
      calls += 1;
      return `u-${calls}`;
    },
  });
  const control = createPipeControl({
    ...options,
    desktopMcp: { forwardMcp: interceptor.forward },
    uuid: (): string => "test",
  });
  return { control, interceptor, toDesktop, errors };
}

function mcpReplyLine(requestId: string, mcpResponse: JsonRecord): string {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      ...wireObject([["request_id", requestId]]),
      response: wireObject([["mcp_response", mcpResponse]]),
    },
  });
}

function parseSentMcp(raw: string): {
  readonly requestId: string;
  readonly rpcId: string | undefined;
  readonly subtype: string | undefined;
  readonly serverName: string | undefined;
  readonly toolName: string | undefined;
  readonly toolArgs: JsonRecord | undefined;
} {
  const parsed: unknown = JSON.parse(raw);
  if (!isJsonRecord(parsed)) {
    throw new Error("expected JSON record");
  }
  const requestId = stringField(parsed, "request_id") ?? "";
  const request = recordField(parsed, "request");
  const message = recordField(request, "message");
  const params = recordField(message, "params");
  return {
    requestId,
    rpcId: stringField(message, "id"),
    subtype: stringField(request, "subtype"),
    serverName: stringField(request, "server_name"),
    toolName: stringField(params, "name"),
    toolArgs: recordField(params, "arguments"),
  };
}

export { desktopCallScene, mcpReplyLine, parseSentMcp };
