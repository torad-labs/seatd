import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";

/*
 * What the stand-in for AGY (`_agy-stand-in.adapter.ts`) finds in the folders it is given: the hooks it runs and the MCP
 * servers it connects to. Like AGY, it keeps a connection once it has it, and asks a server for its tools once, unless
 * the server is somewhere else than it was.
 */

const { existsSync, join, readFileSync }: typeof fixture = fixture;

function hookCommands(folder: string, event: string): readonly string[] {
  const file = join(folder, ".agents/hooks.json");
  if (!existsSync(file)) {
    return [];
  }
  return Object.values(parseJsonRecordLine(readFileSync(file, "utf8")) ?? {})
    .filter(isJsonRecord)
    .flatMap((group) => arrayField(group, event))
    .filter(isJsonRecord)
    .flatMap((entry) => [entry, ...arrayField(entry, "hooks").filter(isJsonRecord)])
    .flatMap((hook) => stringField(hook, "command") ?? []);
}

async function runShell(command: string, input: string, args: readonly string[] = []): Promise<string> {
  const child = Bun.spawn(["/bin/sh", "-c", command, "sh", ...args], {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [said] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return said;
}

/** Where each server of a folder is, by its name. */
function serversOf(folder: string): readonly { name: string; entry: JsonRecord }[] {
  const file = join(folder, ".agents/mcp_config.json");
  if (!existsSync(file)) {
    return [];
  }
  const servers = recordField(parseJsonRecordLine(readFileSync(file, "utf8")), "mcpServers") ?? {};
  return Object.keys(servers).map((name) => ({ name, entry: recordField(servers, name) ?? {} }));
}

/** Asks a server one thing, as AGY does over HTTP. */
async function askServer(entry: JsonRecord, method: string): Promise<JsonRecord | undefined> {
  const headers = new Headers({ "content-type": "application/json" });
  for (const [name, value] of Object.entries(recordField(entry, "headers") ?? {})) {
    headers.set(name, String(value));
  }
  const response = await fetch(stringField(entry, "url") ?? "", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
  });
  return recordField(parseJsonRecordLine(await response.text()), "result");
}

class StandInServers {
  /** The tools of each server it has a connection to, once it has listed them. */
  readonly tools = new Map<string, readonly string[]>();
  /** Where each server is that it has a connection to. */
  readonly connected = new Map<string, string>();

  /** Connects to each server of `folders` that it has no connection to. One with no address is only named. */
  async connect(folders: readonly string[]): Promise<void> {
    const found = folders
      .flatMap(serversOf)
      .filter(({ name, entry }) => this.connected.get(name) !== (stringField(entry, "url") ?? ""));
    await Promise.all(
      found.map(async ({ name, entry }) => {
        this.connected.set(name, stringField(entry, "url") ?? "");
        if (entry.url === undefined) {
          this.tools.set(name, []);
        } else if ((await askServer(entry, "initialize")) !== undefined) {
          const listed = arrayField(await askServer(entry, "tools/list"), "tools").filter(isJsonRecord);
          const names = listed.flatMap((tool) => stringField(tool, "name") ?? []);
          this.tools.set(name, names);
        }
      }),
    );
  }
}

/** Runs what its folders name for an event of a chat, and answers what the last of them that spoke said. */
async function runHooks(
  folders: readonly string[],
  { event, conversation, about }: { event: string; conversation: string; about: JsonRecord },
): Promise<JsonRecord> {
  const input = JSON.stringify({
    hookEventName: event,
    cwd: process.cwd(),
    conversationId: conversation,
    rootConversationId: conversation,
    ...about,
  });
  let said: JsonRecord = {};
  for (const command of folders.flatMap((folder) => hookCommands(folder, event))) {
    said = parseJsonRecordLine(await runShell(command, input)) ?? said;
  }
  return said;
}

export { runHooks, runShell, StandInServers };
