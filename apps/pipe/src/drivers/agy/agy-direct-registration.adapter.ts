import type { AcpMcpServer } from "../../acp/acp.types.ts";
import { createAgyRegistration } from "../../acp/acp-agy-registration.adapter.ts";
import { recordField } from "../../acp/acp-json.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import type { ToolRelay, ToolScope } from "./agy-direct-relay.types.ts";
import { mountSdkBundle } from "./agy-owner.adapter.ts";

const VALID_NAME = /^[A-Za-z0-9_-]+$/u;
type Prefix = "ccd" | "seatd-desktop";
type Upfront = ReadonlyMap<string, readonly string[]>;
interface TerminalRegistration {
  home: string;
  namespace: string[];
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
  options: { terminal: TerminalRegistration; upfront: Upfront; all: readonly string[] },
): void {
  const occupied = new Set(options.all.map(agyCatalogNameOf));
  for (const prefix of ["ccd", "seatd-desktop"] as const) {
    const keys = eligible(tools, options.upfront, occupied, prefix);
    if (keys.size > 0) {
      mount(connection, options.terminal, prefix, keys);
    }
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
  } catch (error) {
    source.close();
    throw error;
  }
}

function writeRegisteredServers(
  connection: Pick<ToolRelay, "bundles" | "folder">,
  servers: readonly AcpMcpServer[],
  options: { readonly upfront?: Upfront | undefined } = {},
): void {
  const { upfront } = options;
  const mounted = new Set<string>();
  for (const { source, keys } of connection.bundles) {
    const bundleUpfront = new Map<string, readonly string[]>();
    const subset = servers.flatMap((server) => {
      const name = keys.get(server.name);
      if (!(name !== undefined && name !== "")) {
        return [];
      }
      mounted.add(server.name);
      const eager = upfront?.get(server.name);
      if (eager) {
        bundleUpfront.set(name, eager);
      }
      // Keep the original, scoped URL. Only the native config key changes.
      return [{ ...server, name }];
    });
    source.write(subset, bundleUpfront);
  }
  required(connection.folder).write(
    servers.filter((server) => !mounted.has(server.name)),
    upfront,
  );
}

export { startup, type TerminalRegistration, writeRegisteredServers };
