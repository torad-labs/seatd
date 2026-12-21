import { pipeBindings } from "../composition/pipe-bindings.ts";
import type { DesktopRecord } from "./pipe-desktop.port.ts";

/* Desktop's side of a control call in tests: the reply it writes back, and what the launcher sent it. */

function mcpReplyLine(requestId: string, mcpResponse: DesktopRecord): string {
  const bridge = pipeBindings.process.desktop.startSession;
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      ...bridge.wireObject([["request_id", requestId]]),
      response: bridge.wireObject([["mcp_response", mcpResponse]]),
    },
  });
}

function parseSentMcp(raw: string): {
  readonly requestId: string;
  readonly subtype: string | undefined;
  readonly serverName: string | undefined;
  readonly toolName: string | undefined;
  readonly toolArgs: DesktopRecord | undefined;
} {
  const bridge = pipeBindings.process.desktop.startSession;
  const parsed: unknown = JSON.parse(raw);
  if (!bridge.isJsonRecord(parsed)) {
    throw new Error("expected JSON record");
  }
  const requestId = bridge.stringField(parsed, "request_id") ?? "";
  const request = bridge.recordField(parsed, "request");
  const message = bridge.recordField(request, "message");
  const params = bridge.recordField(message, "params");
  return {
    requestId,
    subtype: bridge.stringField(request, "subtype"),
    serverName: bridge.stringField(request, "server_name"),
    toolName: bridge.stringField(params, "name"),
    toolArgs: bridge.recordField(params, "arguments"),
  };
}

export { mcpReplyLine, parseSentMcp };
