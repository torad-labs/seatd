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
import { startup, type TerminalRegistration } from "./agy-direct-registration.adapter.ts";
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
  readonly bundles: Array<{
    source: AgyRegistration;
    release(): void;
    keys: Map<string, string>;
    prefix: string;
  }> = [];
  // Only outstanding first-page addresses for this opening handshake.
  readonly opening = new Set<string>();
  opened: (() => void) | undefined;
  readonly lazy = new Set<string>();
  lazyServers(): readonly string[] {
    return [...this.lazy];
  }
  endRegistration(): void {
    this.opened = undefined;
    this.opening.clear();
    this.lazy.clear();
  }
  awaitingLists(): boolean {
    return this.opening.size > 0;
  }
  get initialServers(): number {
    return this.bundles.reduce((sum, b) => sum + b.keys.size, 0);
  }
  manifests: ReadonlyMap<string, SdkMcpManifest> | undefined;
  names: readonly string[] = [];
  launch: readonly string[] = [];
  registered(): readonly string[] {
    return registration({ names: this.names, manifests: {} }, this.launch).allNames;
  }
  catalogName(name: string): string {
    for (const bundle of this.bundles) {
      const key = bundle.keys.get(name);
      if (key !== undefined && key !== "") {
        return `${bundle.prefix}_${key}`;
      }
    }
    return agyCatalogNameOf(name);
  }
  install(servers: readonly AcpMcpServer[], upfront?: ReadonlyMap<string, readonly string[]>): void {
    const mounted = new Set<string>();
    for (const { source, keys } of this.bundles) {
      const options = new Map<string, readonly string[]>();
      const subset = servers.flatMap((server) => {
        const name = keys.get(server.name);
        if (!(name !== undefined && name !== "")) {
          return [];
        }
        mounted.add(server.name);
        const eager = upfront?.get(server.name);
        if (eager) {
          options.set(name, eager);
        }
        // Keep the original, scoped URL. Only the native config key changes.
        return [{ ...server, name }];
      });
      source.write(subset, options);
    }
    required(this.folder).write(
      servers.filter((server) => !mounted.has(server.name)),
      upfront,
    );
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
    const routes = parsed.allNames.map((name) => this.catalogName(name));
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
    for (const name of removed) {
      this.opening.delete(name);
      this.lazy.delete(name);
    }
    if (this.opening.size === 0 && this.opened) {
      const listed = this.opened;
      this.opened = undefined;
      setImmediate(listed);
    }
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
    {
      lookup,
      terminal,
    }: { lookup?: ToolLookup | undefined; terminal?: TerminalRegistration | undefined } = {},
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
    // Native plugins are discovered at startup. Workspace registrations may
    // first be consulted at turn load. Register each server exactly once.
    if (terminal && upfront && parsed.manifests.size > 0) {
      startup(this, tools, terminal, { upfront, all: parsed.allNames });
    }
    this.install(agyMcpServersOf(parsed, bridge), upfront);
    const bundled = this.initialServers > 0;
    if (lookup && upfront) {
      observe({
        kind: "toolRegistration",
        id: crypto.randomUUID(),
        lookup,
        isBundled: bundled,
        early: this.initialServers,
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
    this.endRegistration();
    for (const { source, release } of this.bundles.splice(0)) {
      try {
        release();
      } finally {
        source.close();
      }
    }
    this.folder?.close();
    this.folder = undefined;
  }
}

export { DirectTools };
