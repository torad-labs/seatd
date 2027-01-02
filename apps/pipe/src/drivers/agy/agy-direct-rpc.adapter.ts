import type { SdkMcpManifest } from "../../acp/acp.types.ts";
import type { AgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import { arrayField, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { startSdkMcpBridge } from "../../acp/acp-mcp-bridge.adapter.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import type {
  CallApproval,
  ListedPage,
  SdkBridgeHandle,
  SdkCaller,
  SdkMessageForwarder,
} from "../../acp/acp-sdk-bridge.types.ts";
import type { Observe } from "../../stream/operation.types.ts";
import { failureMessage } from "../../stream/operation-failure.policy.ts";
import type { ToolLookup } from "../../stream/tool-lookup.types.ts";
import { cancelledBy, permissionEdits } from "./agy-direct-approval.policy.ts";
import type { Answer, ToolRelay } from "./agy-direct-relay.types.ts";
import { eagerCount, nativeList } from "./agy-tool-lookup.policy.ts";

interface RelayOptions {
  readonly folder: AgyRegistration;
  readonly lookup?: ToolLookup | undefined;
  readonly manifests?: ReadonlyMap<string, SdkMcpManifest> | undefined;
}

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
      !((typeof approved === "string" && approved !== "") || connection.serves(server))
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
async function approveCall(
  connection: ToolRelay,
  observe: Observe,
  options: { readonly server: string; readonly message: JsonRecord; readonly signal: AbortSignal },
): Promise<CallApproval> {
  const { server, message, signal } = options;
  const params = recordField(message, "params");
  const input = recordField(params, "arguments");
  const name = stringField(params, "name");
  if (!(name !== undefined && name !== "" && input && connection.serves(server))) {
    return "Unregistered tool or missing arguments";
  }
  const id = crypto.randomUUID();
  const call = crypto.randomUUID();
  const result = await connection.request(id, signal, observe, {
    send: () => observe({ kind: "ask", id, call, name: `mcp__${agyCatalogNameOf(server)}__${name}`, input }),
    matches: (value: Answer) =>
      value.kind === "decision" && (value.call === undefined || value.call === call),
  });
  if (result === undefined || signal.aborted || !connection.folder) {
    return failureMessage("review_disconnected");
  }
  if (result.kind === "cancel") {
    return failureMessage(cancelledBy(result));
  }
  if (result.kind !== "decision") {
    return failureMessage("review_invalid");
  }
  permissionEdits(result, observe);
  if (result.verdict === "deny") {
    return "Desktop denied this tool call.";
  }
  if (result.verdict === "answer" && !result.answer) {
    return failureMessage("review_invalid");
  }
  return { approved: true, toolUseId: call, ...(result.answer && { input: result.answer }) };
}

function openRelay(connection: ToolRelay, observe: Observe, options: RelayOptions): Promise<SdkBridgeHandle> {
  const { folder, lookup, manifests } = options;
  return startSdkMcpBridge({
    hostSessionId: Bun.env.CLAUDE_CODE_HOST_SESSION_ID,
    log: () => undefined,
    manifestOf: (name: string) => {
      if (!connection.serves(name)) {
        return;
      }
      return manifests?.get(name);
    },
    ...(lookup && {
      reshape: {
        initialize: (_server: string, result: JsonRecord) => result,
        toolsList: (_server: string, page: JsonRecord) => nativeList(page, lookup),
      },
    }),

    onToolsListed: listedPage(observe, lookup),
    approveCall: (server: string, message: JsonRecord, { signal }: { signal: AbortSignal }) =>
      approveCall(connection, observe, { server, message, signal }),
    forward: forwarder(connection, folder, observe),
  });
}

export { openRelay };
