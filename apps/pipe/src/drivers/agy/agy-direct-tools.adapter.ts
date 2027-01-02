import type { AcpMcpServer } from "../../acp/acp.types.ts";
import { type AgyRegistration, createAgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import { agyMcpServersOf } from "../../acp/acp-mcp.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import type { SdkBridgeHandle } from "../../acp/acp-sdk-bridge.types.ts";
import {
  type RegisteredMcpEntry,
  type RegisteredMcpSource,
  readRegisteredServers,
  reconnectRegisteredServer,
  toggleRegisteredServer,
} from "../../adapters/host-files/agy-mcp-config-files.adapter.ts";
import type { Observe } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import type { ToolLookup } from "../../stream/tool-lookup.types.ts";
import {
  startup,
  type TerminalRegistration,
  writeRegisteredServers,
} from "./agy-direct-registration.adapter.ts";
import type { Answer, ToolScope } from "./agy-direct-relay.types.ts";
import { openRelay } from "./agy-direct-rpc.adapter.ts";
import { registration, validTools } from "./agy-direct-tool-config.policy.ts";
import { upfrontNames } from "./agy-tool-lookup.policy.ts";

interface Address {
  matches(reply: Answer): boolean;
  resume(reply: Answer | undefined): void;
  withdraw(): void;
}

interface ReplaceToolsOptions {
  readonly names: readonly string[];
  readonly external?: readonly AcpMcpServer[] | undefined;
  readonly errors?: Readonly<Record<string, string>> | undefined;
}

interface StartToolsOptions {
  readonly launch?: readonly string[] | undefined;
  readonly lookup?: ToolLookup | undefined;
  readonly terminal?: TerminalRegistration | undefined;
}

/** One registration. Only physical handles and live RPC reply addresses survive between calls. */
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

  private sources(): readonly RegisteredMcpSource[] {
    const listed: RegisteredMcpSource[] = [];
    for (const bundle of this.bundles) {
      listed.push({ dir: bundle.source.dir, prefix: bundle.prefix });
    }
    if (this.folder !== undefined) {
      listed.push({ dir: this.folder.dir });
    }
    return listed;
  }

  entries(): readonly RegisteredMcpEntry[] {
    return readRegisteredServers(this.sources(), this.bridge?.urlPrefix);
  }

  registered(): readonly string[] {
    return this.entries().map((entry) => entry.name);
  }

  serves(server: string): boolean {
    return this.entries().some(
      (entry) => !entry.isDisabled && entry.transport === "sdk" && entry.name === server,
    );
  }

  get initialServers(): number {
    return this.bundles.reduce((sum, b) => sum + b.keys.size, 0);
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
    writeRegisteredServers(this, servers, { upfront });
  }

  private mutateRegistration(
    id: string,
    observe: Observe,
    apply: () => boolean,
  ): "local" | "unavailable" | "scope_mismatch" | "io_error" {
    if (!this.folder) {
      return "unavailable";
    }
    try {
      if (!apply()) {
        return "scope_mismatch";
      }
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      return "io_error";
    }
    observe({ kind: "ack", id, facts: { [wireNames.seatdSource]: "registration" } });
    return "local";
  }

  replace(
    id: string,
    observe: Observe,
    requested: ReplaceToolsOptions,
  ): "local" | "unavailable" | "scope_mismatch" | "io_error" {
    if (!(this.folder && this.bridge)) {
      return "unavailable";
    }
    const set: ToolScope = {
      names: requested.names,
      manifests: {},
      ...(requested.external !== undefined && { external: requested.external }),
    };
    const previous = this.registered();
    const parsed = registration(set, []);
    const routes = parsed.allNames.map((name) => this.catalogName(name));
    if (!validTools(set, []) || new Set(routes).size !== routes.length) {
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
    const added = parsed.allNames.filter((name) => !previous.includes(name));
    const removed = previous.filter((name) => !parsed.allNames.includes(name));
    observe({
      kind: "ack",
      id,
      facts: { added, removed, errors: requested.errors ?? {}, [wireNames.seatdSource]: "registration" },
    });
    return "local";
  }

  toggle(
    id: string,
    observe: Observe,
    options: { readonly serverName: string; readonly isEnabled: boolean },
  ): "local" | "unavailable" | "scope_mismatch" | "io_error" {
    return this.mutateRegistration(id, observe, () =>
      toggleRegisteredServer(this.sources(), {
        bridgeUrlPrefix: this.bridge?.urlPrefix,
        serverName: options.serverName,
        isEnabled: options.isEnabled,
      }),
    );
  }

  reconnect(
    id: string,
    observe: Observe,
    options: { readonly serverName: string; readonly clearCatalog?: ((key: string) => void) | undefined },
  ): "local" | "unavailable" | "scope_mismatch" | "io_error" {
    return this.mutateRegistration(id, observe, () => {
      const key = reconnectRegisteredServer(this.sources(), {
        bridgeUrlPrefix: this.bridge?.urlPrefix,
        serverName: options.serverName,
      });
      if (key === undefined) {
        return false;
      }
      options.clearCatalog?.(key);
      return true;
    });
  }

  async start(tools: ToolScope, observe: Observe, options: StartToolsOptions = {}): Promise<string> {
    const launch = options.launch ?? [];
    const { lookup, terminal } = options;
    const parsed = registration(tools, launch);
    const folder = createAgyRegistration({
      env: Bun.env,
      shouldPreserveExisting: true,
      log: () => undefined,
    });
    this.folder = folder;

    const bridge = await openRelay(this, observe, { folder, lookup, manifests: parsed.manifests });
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
      startup(this, tools, { terminal, upfront, all: parsed.allNames });
    }
    this.install(agyMcpServersOf(parsed, bridge), upfront);
    const isBundled = this.initialServers > 0;
    if (lookup && upfront) {
      observe({
        kind: "toolRegistration",
        id: crypto.randomUUID(),
        lookup,
        isBundled,
        early: this.initialServers,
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
    this.calls.clear();
    this.bridge?.close();
    this.bridge = undefined;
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
