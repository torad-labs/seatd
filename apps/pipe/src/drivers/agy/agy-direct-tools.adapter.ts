import type { AcpMcpServer, SdkMcpManifest } from "../../acp/acp.types.ts";
import { type AgyRegistration, createAgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import { agyMcpServersOf } from "../../acp/acp-mcp.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import type { SdkBridgeHandle } from "../../acp/acp-sdk-bridge.types.ts";
import type { Observe } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import type { Answer, RelayRules, ToolScope } from "./agy-direct-relay.types.ts";
import { openRelay } from "./agy-direct-rpc.adapter.ts";
import { registration } from "./agy-direct-tool-config.policy.ts";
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
    rules: RelayRules = {},
  ): Promise<string> {
    const { lookup } = rules;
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

    const bridge = await openRelay(this, observe, folder, rules);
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
