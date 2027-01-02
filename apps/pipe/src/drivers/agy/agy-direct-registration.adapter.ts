import { createAgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import { recordField } from "../../acp/acp-json.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import type { ToolRelay, ToolScope } from "./agy-direct-relay.types.ts";
import { mountSdkBundle } from "./agy-owner.adapter.ts";

const VALID_NAME = /^[A-Za-z0-9_-]+$/u;
type Prefix = "ccd" | "seatd-desktop";
type Upfront = ReadonlyMap<string, readonly string[]>;
interface TerminalRegistration {
  home: string;
  namespace: string[];
  listed(): void;
}
function eligible(
  tools: ToolScope,
  upfront: Upfront,
  occupied: Set<string>,
  prefix: Prefix,
): Map<string, string> {
  const keys = new Map<string, string>();
  const add = (server: string): void => {
    const name = agyCatalogNameOf(server);
    // Plugins add "<plugin>_" to the declared name. Preserve Desktop's
    // existing ccd_* namespace. Other relays use a private prefix only
    // when the host has requested early loading. Never derive a mount
    // point from an untrusted tool or server name.
    let selectedIsExcluded: boolean;
    if (prefix === "ccd") {
      selectedIsExcluded = !name.startsWith("ccd_");
    } else {
      selectedIsExcluded = name.startsWith("ccd_") || !upfront.has(server);
    }
    if (selectedIsExcluded) {
      return;
    }
    let key: string;
    if (prefix === "ccd") {
      key = name.slice("ccd_".length);
    } else {
      key = name;
    }
    if (!(VALID_NAME.test(key) && recordField(recordField(tools.manifests, server), "toolsListResult"))) {
      return;
    }
    if (prefix !== "ccd" && occupied.has(`${prefix}_${key}`)) {
      return;
    }
    keys.set(server, key);
  };
  for (const server of tools.names) {
    add(server);
  }
  return keys;
}
function startup(
  connection: ToolRelay,
  tools: ToolScope,
  terminal: TerminalRegistration,
  { upfront, all }: { upfront: Upfront; all: readonly string[] },
): void {
  const occupied = new Set(all.map(agyCatalogNameOf));
  for (const prefix of ["ccd", "seatd-desktop"] as const) {
    const keys = eligible(tools, upfront, occupied, prefix);
    if (keys.size > 0) {
      mount(connection, terminal, prefix, keys);
    }
  }
  if (connection.opening.size > 0) {
    connection.opened = terminal.listed;
  }
}

function mount(
  connection: ToolRelay,
  terminal: TerminalRegistration,
  prefix: Prefix,
  keys: Map<string, string>,
): void {
  const source = createAgyRegistration({
    env: Bun.env,
    shouldPreserveExisting: true,
    log: () => undefined,
  });
  try {
    const release = mountSdkBundle(source.dir, terminal.home, terminal.namespace, prefix);
    if (!release) {
      source.close();
      return;
    }
    connection.bundles.push({ source, keys, release, prefix });
    for (const server of keys.keys()) {
      connection.opening.add(server);
    }
  } catch (error) {
    source.close();
    throw error;
  }
}

export { startup, type TerminalRegistration };
