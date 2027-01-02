import type { ParsedMcpServers, RequestedMcpServers, SdkMcpManifest } from "../../acp/acp.types.ts";
import { type AgyRegistration, createAgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import { type BriefServer, toolRecordsOf } from "../../acp/acp-brief.policy.ts";
import { recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { agyMcpServersOf, parseInitializeMcpRequest } from "../../acp/acp-mcp.policy.ts";
import { EMPTY_SHARE, shareOfServer, shareWith } from "../../acp/acp-mcp-share.policy.ts";
import type { McpShare } from "../../acp/acp-mcp-share.types.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import type { ListedPage, SdkBridgeHandle } from "../../acp/acp-sdk-bridge.types.ts";
import type { Observe } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import type { Answer, RelayRules } from "./agy-direct-relay.types.ts";
import { allListed, openRelay } from "./agy-direct-rpc.adapter.ts";
import { isMoved, registration } from "./agy-direct-tool-config.policy.ts";
import type { AgyCall } from "./agy-pipe.types.ts";
import { upfrontNames } from "./agy-tool-lookup.policy.ts";
import { calledServer } from "./agy-tool-names.policy.ts";

interface Address {
  matches(reply: Answer): boolean;
  resume(reply: Answer | undefined): void;
  withdraw(): void;
}
type Change = "local" | "unavailable" | "scope_mismatch" | "io_error";
/** What Desktop changes of its servers. What it does not name stays, but for the tools declared at once. */
interface Asked {
  readonly id: string;
  readonly asked?: ParsedMcpServers;
  readonly share?: McpShare;
  readonly upfront?: DirectTools["upfront"];
  readonly facts?: JsonRecord;
}

/** One registration. Only live RPC reply addresses survive between calls. */
class DirectTools {
  readonly calls = new Map<string, Address>();
  bridge: SdkBridgeHandle | undefined;
  folder: AgyRegistration | undefined;
  /** The servers Desktop asked for last. */
  asked: ParsedMcpServers = parseInitializeMcpRequest({});
  launch: readonly string[] = [];
  /** Which servers Desktop turned off. */
  share: McpShare = EMPTY_SHARE;
  /** The tools AGY is to declare to its model at once, by server, until Desktop asks for other servers. */
  upfront: ReadonlyMap<string, readonly string[]> | undefined;
  /**
   * Each server AGY was given, with what it was told of it. AGY keeps its connection to one that is taken away, and
   * asks nothing again when that one comes back, so this is kept as long as the relay is.
   */
  readonly described = new Map<string, SdkMcpManifest>();
  /** The servers AGY was given and has not come for, which it does as it starts to answer. */
  readonly awaited = new Map<string, PromiseWithResolvers<void>>();

  registered(): readonly string[] {
    return registration(this.asked, this.launch).allNames;
  }
  off(): readonly string[] {
    return this.registered().filter((name) => shareOfServer(this.share, name).isOff);
  }
  serves(server: string): boolean {
    return this.asked.sdkNames.includes(server) && !shareOfServer(this.share, server).isOff;
  }
  manifestOf(server: string): SdkMcpManifest | undefined {
    return this.asked.manifests.get(server);
  }

  /** The servers whose tools AGY can call now, by the names it calls them by. */
  known(): readonly BriefServer[] {
    const off = this.off();
    return this.registered()
      .filter((name) => !(off.includes(name) || this.awaited.has(name)))
      .map((name) => {
        const said = this.described.get(name);
        return {
          name: agyCatalogNameOf(name),
          instructions: stringField(said?.initializeResult, "instructions"),
          tools: toolRecordsOf(said?.toolsListResult),
        };
      });
  }
  /** The server of this call when it was taken from AGY, which still has its connection to it. */
  withheld(call: AgyCall): string | undefined {
    const server = calledServer(call, [...this.described.keys()]);
    if (server !== undefined && (!this.registered().includes(server) || this.off().includes(server))) {
      return server;
    }
  }

  introduced(server: string, result: JsonRecord): void {
    this.describe(server, { initializeResult: result });
    if (recordField(result, "capabilities")?.tools === undefined) {
      this.came(server);
    }
  }
  listed(server: string, { page, hasCursor }: ListedPage): void {
    let tools = toolRecordsOf(page) ?? [];
    if (hasCursor) {
      tools = [...(toolRecordsOf(this.described.get(server)?.toolsListResult) ?? []), ...tools];
    }
    this.describe(server, { toolsListResult: { tools: [...tools] } });
    if (stringField(page, "nextCursor") === undefined) {
      this.came(server);
    }
  }
  came(server: string): void {
    this.awaited.get(server)?.resolve();
    this.awaited.delete(server);
  }
  private describe(server: string, said: Partial<SdkMcpManifest>): void {
    const before = this.described.get(server) ?? { initializeResult: undefined, toolsListResult: undefined };
    this.described.set(server, { ...before, ...said });
  }

  /**
   * AGY starts an answer, and comes for the servers it does not have yet. It refuses a call of a tool it has not
   * listed, so the answer waits for the servers that are relayed here. One with an address of its own is out of sight.
   */
  met(): Promise<void> | undefined {
    const names = [...this.awaited.keys()];
    const release = (): void => {
      for (const name of names) {
        this.came(name);
      }
    };
    const relayed = names.filter((name) => this.serves(name)).map((name) => this.awaited.get(name)?.promise);
    if (relayed.length > 0) {
      return allListed(relayed).finally(release);
    }
    release();
  }

  /** Writes the folder AGY reads as it starts to answer. What is asked holds only once it is written. */
  private give(asked: ParsedMcpServers, share: McpShare, upfront: DirectTools["upfront"]): void {
    const parsed = registration(asked, this.launch);
    required(this.folder).write(agyMcpServersOf(parsed, required(this.bridge), share), upfront);
    for (const name of asked.allNames.filter((one) => isMoved(this.asked, asked, one))) {
      // Another server by the name of an earlier one: what was said of that one is not true of it.
      this.came(name);
      this.described.delete(name);
    }
    this.upfront = upfront;
    this.asked = asked;
    this.share = share;
    const given = parsed.allNames.filter((name) => !shareOfServer(share, name).isOff);
    for (const name of this.awaited.keys()) {
      if (!given.includes(name)) {
        // Taken away before AGY came for it: AGY has no connection to it.
        this.came(name);
        this.described.delete(name);
      }
    }
    for (const name of given) {
      if (!this.described.has(name)) {
        this.describe(name, asked.manifests.get(name) ?? {});
        this.awaited.set(name, Promise.withResolvers());
      }
    }
  }
  /** Gives AGY what Desktop changed, and tells Desktop when it is given. */
  private change(
    { id, asked = this.asked, share = this.share, upfront, facts = {} }: Asked,
    observe: Observe,
  ): Change {
    if (!(this.folder && this.bridge)) {
      return "unavailable";
    }
    const routes = registration(asked, this.launch).allNames.map(agyCatalogNameOf);
    if (new Set(routes).size !== routes.length) {
      return "scope_mismatch";
    }
    try {
      this.give(asked, share, upfront);
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      return "io_error";
    }
    observe({ kind: "ack", id, facts: { ...facts, [wireNames.seatdSource]: "registration" } });
    return "local";
  }

  /**
   * What Desktop said of a server ahead of time holds for the opening alone, also for one that stays. Later lists are
   * asked of Desktop. Existing RPCs keep their own addresses.
   */
  replace(id: string, servers: RequestedMcpServers, observe: Observe): Change {
    const { errors, ...asked } = servers;
    const before = this.asked.allNames;
    const added = asked.allNames.filter((name) => !before.includes(name));
    const removed = before.filter((name) => !asked.allNames.includes(name));
    const facts = { added, removed, errors: { ...errors } };
    return this.change({ id, asked, facts }, observe);
  }
  /** Desktop has a server back. AGY goes to one it has no connection to as it reads the folder again. */
  reconnect(id: string, server: string, observe: Observe): Change {
    if (!this.registered().includes(server)) {
      return "unavailable";
    }
    const change = this.change({ id, upfront: this.upfront }, observe);
    if (change === "local" && this.serves(server) && !this.described.get(server)?.toolsListResult) {
      this.awaited.set(server, Promise.withResolvers());
    }
    return change;
  }
  switch(id: string, server: string, isOn: boolean, observe: Observe): Change {
    if (!this.registered().includes(server)) {
      return "unavailable";
    }
    const share = shareWith(this.share, server, !isOn);
    return this.change({ id, share, upfront: this.upfront }, observe);
  }

  async start(
    asked: ParsedMcpServers,
    observe: Observe,
    launch: readonly string[] = [],
    rules: RelayRules = {},
  ): Promise<string> {
    const { lookup } = rules;
    this.launch = launch;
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
    const upfront = lookup && upfrontNames(asked.manifests, lookup);
    this.give(asked, EMPTY_SHARE, upfront);
    if (lookup && upfront) {
      observe({
        kind: "toolRegistration",
        id: crypto.randomUUID(),
        lookup,
        servers: asked.sdkNames.length,
        manifests: asked.manifests.size,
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
    for (const server of this.awaited.keys()) {
      this.came(server);
    }
    this.described.clear();
    this.asked = parseInitializeMcpRequest({});
    this.launch = [];
    this.calls.clear();
    this.bridge?.close();
    this.bridge = undefined;
    this.folder?.close();
    this.folder = undefined;
  }
}

export { DirectTools };
