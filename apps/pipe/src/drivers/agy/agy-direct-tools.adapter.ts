import type { AcpMcpServer, SdkMcpManifest } from "../../acp/acp.types.ts";
import { type AgyRegistration, createAgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { agyMcpServersOf } from "../../acp/acp-mcp.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import type { CallApproval, SdkBridgeHandle } from "../../acp/acp-sdk-bridge.types.ts";
import type { Observe } from "../../stream/operation.types.ts";
import { failureMessage } from "../../stream/operation-failure.policy.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import type { ToolLookup } from "../../stream/tool-lookup.types.ts";
import { cancelledBy, permissionEdits } from "./agy-direct-approval.policy.ts";
import type { Answer, ToolScope } from "./agy-direct-relay.types.ts";
import { openRelay } from "./agy-direct-rpc.adapter.ts";
import { registration, validTools } from "./agy-direct-tool-config.policy.ts";
import { upfrontNames } from "./agy-tool-lookup.policy.ts";

interface Address {
  matches(reply: Answer): boolean;
  resume(reply: Answer | undefined): void;
  withdraw(): void;
}

/** One registration. Only live RPC reply addresses survive between calls. */
class DirectTools {
  readonly calls = new Map<string, Address>();
  bridge: SdkBridgeHandle | undefined;
  folder: AgyRegistration | undefined;
  manifests: ReadonlyMap<string, SdkMcpManifest> | undefined;
  names: readonly string[] = [];
  launch: readonly string[] = [];
  registered(): readonly string[] {
    return registration({ names: this.names, manifests: {} }, this.launch).allNames;
  }
  install(servers: readonly AcpMcpServer[], upfront?: ReadonlyMap<string, readonly string[]>): void {
    required(this.folder).write(servers, upfront);
  }

  replace(
    id: string,
    names: readonly string[],
    observe: Observe,
  ): "local" | "unavailable" | "scope_mismatch" | "io_error" {
    if (!(this.folder && this.bridge)) {
      return "unavailable";
    }
    const set = { names, manifests: {} };
    if (!validTools(set, this.launch)) {
      return "scope_mismatch";
    }
    const added = names.filter((name) => !this.names.includes(name));
    const removed = this.names.filter((name) => !names.includes(name));
    const parsed = registration(set, this.launch);
    const routes = parsed.allNames.map(agyCatalogNameOf);
    if (new Set(routes).size !== routes.length) {
      return "scope_mismatch";
    }
    try {
      this.install(agyMcpServersOf(parsed, this.bridge));
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      return "io_error";
    }
    // A refresh invalidates even a same-name launch snapshot. Subsequent
    // list requests go to Desktop. Existing RPCs keep their own addresses.
    this.manifests = undefined;
    this.names = [...names];
    observe({
      kind: "ack",
      id,
      facts: { added, removed, errors: {}, [wireNames.seatdSource]: "registration" },
    });
    return "local";
  }

  async start(
    tools: ToolScope,
    observe: Observe,
    launch: readonly string[] = [],
    { lookup }: { lookup?: ToolLookup | undefined } = {},
  ): Promise<string> {
    this.names = tools.names;
    this.launch = launch;
    const parsed = registration(tools, launch);
    this.manifests = parsed.manifests;
    const folder = createAgyRegistration({
      env: Bun.env,
      shouldPreserveExisting: true,
      log: () => undefined,
    });
    this.folder = folder;

    const bridge = await openRelay(this, observe, folder, lookup);
    if (this.folder !== folder) {
      bridge.close();
      throw new Error("Registration closed");
    }
    this.bridge = bridge;
    let upfront: ReadonlyMap<string, readonly string[]> | undefined;
    if (lookup) {
      upfront = upfrontNames(parsed.manifests, lookup);
    } else {
      upfront = undefined;
    }
    this.install(agyMcpServersOf(parsed, bridge), upfront);
    if (lookup && upfront) {
      observe({
        kind: "toolRegistration",
        id: crypto.randomUUID(),
        lookup,
        servers: parsed.sdkNames.length,
        manifests: parsed.manifests.size,
        eager: Array.from(upfront.values()).reduce((count, names) => count + names.length, 0),
      });
    }
    return folder.dir;
  }
  async approve(
    server: string,
    message: JsonRecord,
    signal: AbortSignal,
    observe: Observe,
  ): Promise<CallApproval> {
    const params = recordField(message, "params");
    const input = recordField(params, "arguments");
    const name = stringField(params, "name");
    if (!(name !== undefined && name !== "" && input && this.names.includes(server))) {
      return "Unregistered tool or missing arguments";
    }
    const id = crypto.randomUUID();
    const call = crypto.randomUUID();

    const result = await this.request(id, signal, observe, {
      send: () =>
        observe({ kind: "ask", id, call, name: `mcp__${agyCatalogNameOf(server)}__${name}`, input }),
      matches: (value: Answer) =>
        value.kind === "decision" && (value.call === undefined || value.call === call),
    });
    if (!(result !== undefined) || signal.aborted || !this.folder) {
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
    // Unlike PreToolUse, this bridge can forward the host's replacement
    // arguments. Only the arguments change, never the addressed server or tool.
    return { approved: true, toolUseId: call, ...(result.answer && { input: result.answer }) };
  }
  async request(
    id: string,
    signal: AbortSignal | undefined,
    observe: Observe,

    { send, matches }: { send(): void; matches: Address["matches"] },
  ): Promise<Answer | undefined> {
    if (signal?.aborted || !this.folder) {
      return undefined;
    }
    const response = Promise.withResolvers<Answer | undefined>();
    const withdraw = (): void => {
      if (this.calls.delete(id)) {
        response.resolve(undefined);
        observe({ kind: "withdrawn", id });
      }
    };
    this.calls.set(id, { matches, resume: response.resolve, withdraw });
    signal?.addEventListener("abort", withdraw, { once: true });
    try {
      send();
      return await response.promise;
    } finally {
      this.calls.delete(id);
      signal?.removeEventListener("abort", withdraw);
    }
  }
  answer(reply: Answer): "answered" | "expired" | undefined {
    const address = this.calls.get(reply.id);
    if (!address) {
      return undefined;
    }
    if (reply.kind !== "cancel" && !address.matches(reply)) {
      return "expired";
    }
    this.calls.delete(reply.id);
    address.resume(reply);
    return "answered";
  }
  close(): void {
    for (const address of this.calls.values()) {
      address.withdraw();
    }
    this.manifests = undefined;
    this.names = [];
    this.launch = [];
    this.calls.clear();
    this.bridge?.close();
    this.bridge = undefined;
    this.folder?.close();
    this.folder = undefined;
  }
}

export { DirectTools };
