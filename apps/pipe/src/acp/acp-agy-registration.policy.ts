import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import type { AcpMcpServer, JsonRecord, NameValuePair } from "./acp.types.ts";
import { originScopeOf } from "./acp-carried-launches.policy.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";
import { byName, parseJsonRecordLine, stringField } from "./acp-json.policy.ts";
import {
  type LauncherIdentity,
  launcherLifeOf,
  launcherOfWord,
  launcherWordOf,
} from "./acp-launcher-identity.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";

/*
 * How `seatd-pipe --agy` hands `agy` its MCP servers: as the `mcp_config.json` of a folder `agy` is given, never over
 * ACP. `agy` declares every tool of a server registered over ACP to the model up front and holds all of them, with
 * the person's skills and subagents, to one token budget no setting raises, dropping whole tools past it (measured
 * with agy 1.5.22, December 2026: of Desktop's 160 tools, 27 stayed callable). A server it reads from a config file
 * is lazy instead: listed by name, each tool's whole definition written to `agy`'s own schema file and called through
 * `call_mcp_tool`, outside that budget, so every tool stays callable whatever else the person installed.
 *
 * A server is registered under its name as Claude Desktop writes it in a tool's name (`Claude Browser` is
 * `Claude_Browser`, as in `mcp__Claude_Browser__navigate`): under a name with a space `agy` listed the server and
 * wrote its schema files, and refused every call to it as "not enabled for server" (agy 1.5.22, December 2026).
 */

function recordOfPairs(pairs: readonly NameValuePair[]): JsonRecord {
  return Object.fromEntries(pairs.toSorted(byName).map((pair) => [pair.name, pair.value]));
}

function configEntryOf(server: AcpMcpServer): JsonRecord {
  if ("type" in server) {
    if (server.headers.length === 0) {
      return { url: server.url };
    }
    return { url: server.url, headers: recordOfPairs(server.headers) };
  }
  return { command: server.command, args: [...server.args], env: recordOfPairs(server.env) };
}

/** The `mcp_config.json` that registers `servers` with `agy`, the last of two with one name standing. */
function agyMcpConfigOf(
  servers: readonly AcpMcpServer[],
  upfront?: ReadonlyMap<string, readonly string[]>,
): JsonRecord {
  return {
    mcpServers: Object.fromEntries(
      servers
        .map((server) => {
          const eager = upfront?.get(server.name);
          const entry = configEntryOf(server);
          let selectedEntry: JsonRecord | { tools: { [k: string]: { eager: true } } };
          if (eager?.length) {
            selectedEntry = {
              ...entry,
              tools: Object.fromEntries(eager.map((name) => [name, { eager: true }])),
            };
          } else {
            selectedEntry = entry;
          }
          return {
            name: agyCatalogNameOf(server.name),
            entry: selectedEntry,
          };
        })
        .sort(byName)
        .map(({ name, entry }) => [name, entry]),
    ),
  };
}

/** Whose the folder is: the translator that made it, as the host at `origin` knows that life of its pid. */
function folderOwnerJsonOf(translator: LauncherIdentity, origin: FolderOrigin): string {
  return JSON.stringify({ translator: launcherWordOf(translator), ...origin });
}

/**
 * Whether the translator an owner record names is proven dead: the host answers that this life of its pid is over, or
 * the machine has started again since. A record that names no process, one of another pid space, and a host that does
 * not answer prove nothing. Nor does another boot on macOS, where nothing says which Mac made a folder
 * (`originScopeOf`): it may be of another one, in use there.
 */
function isFolderOwnerDead(
  ownerJson: string,
  host: FolderOrigin,
  read: (pid: number) => Read<ProcessIdentity>,
): boolean {
  const record = parseJsonRecordLine(ownerJson);
  const translator = launcherOfWord(stringField(record, "translator"));
  if (translator === undefined) {
    return false;
  }
  const origin = { pidDomain: stringField(record, "pidDomain"), bootId: stringField(record, "bootId") };
  const scope = originScopeOf(origin, host);
  if (scope === "same") {
    return launcherLifeOf(translator, read(translator.pid)) === "gone";
  }
  return scope === "rebooted";
}

export { agyMcpConfigOf, folderOwnerJsonOf, isFolderOwnerDead };
