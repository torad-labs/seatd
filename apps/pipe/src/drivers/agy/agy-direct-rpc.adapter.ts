import type { AgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import { arrayField, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { startSdkMcpBridge } from "../../acp/acp-mcp-bridge.adapter.ts";
import type {
  CallApproval,
  ListedPage,
  SdkBridgeHandle,
  SdkCaller,
  SdkMessageForwarder,
} from "../../acp/acp-sdk-bridge.types.ts";
import type { Observe } from "../../stream/operation.types.ts";
import type { ToolLookup } from "../../stream/tool-lookup.types.ts";

import type { Answer, RelayRules, ToolRelay } from "./agy-direct-relay.types.ts";
import { eagerCount, nativeList } from "./agy-tool-lookup.policy.ts";

function listedPage(
  observe: Observe,
  lookup: ToolLookup | undefined,
): (server: string, listing: ListedPage) => void {
  return (server: string, { page, hasCursor }: ListedPage): void => {
    const list = arrayField(page, "tools");
    observe({
      kind: "toolsListed",
      id: crypto.randomUUID(),
      server,
      count: list.length,
      eager: eagerCount(list),
      hasCursor,
      ...(lookup && { lookup }),
      characters: JSON.stringify(page).length,
    });
  };
}
function forwarder(connection: ToolRelay, folder: AgyRegistration, observe: Observe): SdkMessageForwarder {
  return async (server: string, message: JsonRecord, caller?: SdkCaller): Promise<JsonRecord | undefined> => {
    // forwardPost resolves the server once and strips any caller-supplied
    // approval id. This exact HTTP exchange can finish even if its server
    // was removed while Desktop was answering. New calls go through approve.
    const meta = recordField(recordField(message, "params"), "_meta");
    const approved = message.method === "tools/call" && stringField(meta, "claudecode/toolUseId");
    if (
      connection.folder !== folder ||
      !((typeof approved === "string" && approved !== "") || connection.names.includes(server))
    ) {
      return;
    }
    const id = crypto.randomUUID();

    const reply = await connection.request(id, caller?.signal, observe, {
      send: () => observe({ kind: "toolRpc", id, server, message }),
      matches: (value: Answer) => matchesTool(value, server, message),
    });
    let body: JsonRecord | undefined;
    if (reply?.kind === "hostReply") {
      body = recordField(reply.result, "mcp_response");
    } else {
      body = undefined;
    }
    if (
      body?.jsonrpc !== "2.0" ||
      body.id !== (message.id ?? 0) ||
      (body.error === undefined) === (body.result === undefined)
    ) {
      return;
    }
    return body;
  };
}
function matchesTool(value: Answer, server: string, message: JsonRecord): boolean {
  if (value.kind !== "hostReply") {
    return false;
  }
  const rpc = recordField(value.result, "mcp_response");
  return (
    (value.result.server_name === undefined || value.result.server_name === server) &&
    rpc?.jsonrpc === "2.0" &&
    rpc.id === (message.id ?? 0) &&
    (rpc.result === undefined) !== (rpc.error === undefined)
  );
}
/** AGY has asked for leave already where it wants it. A call of Desktop's own tool goes to Desktop as it is. */
function approver(connection: ToolRelay): (server: string, message: JsonRecord) => Promise<CallApproval> {
  return (server: string, message: JsonRecord): Promise<CallApproval> => {
    const params = recordField(message, "params");
    let approval: CallApproval = { approved: true, toolUseId: crypto.randomUUID() };
    if (
      (stringField(params, "name") ?? "") === "" ||
      recordField(params, "arguments") === undefined ||
      !connection.names.includes(server)
    ) {
      approval = "Unregistered tool or missing arguments";
    }
    return Promise.resolve(approval);
  };
}
function openRelay(
  connection: ToolRelay,
  observe: Observe,
  folder: AgyRegistration,
  rules: RelayRules,
): Promise<SdkBridgeHandle> {
  const { lookup } = rules;
  return startSdkMcpBridge({
    hostSessionId: Bun.env.CLAUDE_CODE_HOST_SESSION_ID,
    log: () => undefined,
    manifestOf: (name: string) => connection.manifests?.get(name),
    ...(lookup && {
      reshape: {
        initialize: (_server: string, result: JsonRecord) => result,
        toolsList: (_server: string, page: JsonRecord) => nativeList(page, lookup),
      },
    }),

    onToolsListed: listedPage(observe, lookup),
    approveCall: approver(connection),
    forward: forwarder(connection, folder, observe),
  });
}

export { openRelay };
