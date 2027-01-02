import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { appRouteOf } from "./acp-mcp-app-route.service.ts";
import { forwardSdkMessage } from "./acp-mcp-forward.service.ts";
import { appUriOf } from "./acp-mcp-status.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

async function readPage(state: AcpSessionState, name: string, uri: string): Promise<JsonRecord | undefined> {
  const route = appRouteOf(state, name);
  if (
    route === undefined ||
    !arrayField(route.listing, "tools").some((tool) => isJsonRecord(tool) && appUriOf(tool) === uri)
  ) {
    return undefined;
  }
  const rpc = { jsonrpc: "2.0", id: state.deps.uuid(), method: "resources/read", params: { uri } };
  let reply: JsonRecord | undefined;
  if (route.target === undefined) {
    reply = await forwardSdkMessage(state, { serverName: name, message: rpc });
  } else {
    reply = await state.bridge?.readExternalResource?.(route.target, rpc);
  }
  const current = appRouteOf(state, name);
  if (
    current?.firstPage !== route.firstPage ||
    current.target !== route.target ||
    reply?.id !== rpc.id ||
    reply.error !== undefined
  ) {
    return undefined;
  }
  const contents = arrayField(recordField(reply, "result"), "contents");
  if (
    contents.length === 0 ||
    !contents.every(
      (entry) =>
        isJsonRecord(entry) &&
        entry.uri === uri &&
        (typeof entry.text === "string" || typeof entry.blob === "string"),
    )
  ) {
    return undefined;
  }
  return { contents };
}

async function writeAppResource(
  state: AcpSessionState,
  asked: { requestId: string; request: JsonRecord },
): Promise<void> {
  const { requestId, request } = asked;
  const name = stringField(request, "serverName");
  const uri = stringField(request, "uri");
  if (name === undefined || name.length === 0 || uri === undefined || uri.length === 0) {
    state.deps.writeLine(controlError(requestId, "Missing MCP app server or URI"));
    return;
  }
  const page = await readPage(state, name, uri);
  if (!state.isClosed) {
    if (page === undefined) {
      state.deps.writeLine(controlError(requestId, "MCP app resource unavailable"));
      return;
    }
    state.deps.writeLine(controlOk(requestId, page));
  }
}

export { writeAppResource };
