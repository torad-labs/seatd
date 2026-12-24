import { afterAll, expect, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import { agysIn, type FakeAgy, layFakeAgy, messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { type End, endEach, endOwned, ownChild, ownFolder } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { bytesOfReadable, linesOfBytes } from "./acp-files.adapter.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";

afterAll(endOwned);
const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const CONTRACT = new URL("../../../../fixtures/desktop-cli-protocol/protocol-contract.json", import.meta.url);

/** One MCP request `agy` makes of a server of its folder, answered with a result. */
async function resultOf(
  agy: FakeAgy,
  request: {
    readonly server: string;
    readonly method: string;
    readonly params: JsonRecord;
    readonly id: string;
  },
): Promise<JsonRecord | undefined> {
  return recordField(await agy.cue({ cue: "mcp", ...request }), "result");
}

/**
 * What `agy` does with the catalog: it calls each tool that its server lists with the proof the tool's schema asks
 * for, which it can know from nowhere else. The text it was answered with, by proof.
 */
async function callCatalog(home: string): Promise<readonly (readonly [string, string])[]> {
  await waitUntil(async () => (await messagesGivenIn(home)).length === 1, "agy reading the message");
  const [agy] = await agysIn(home);
  if (agy === undefined) {
    throw new Error("no agy runs");
  }
  const answered: [string, string][] = [];
  const servers = recordField(await agy.cue({ cue: "state" }), "mcpServers") ?? {};
  for (const [server, tools] of Object.entries(servers)) {
    const params = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "agy", version: "1" },
    };
    const said = await resultOf(agy, { server, method: "initialize", params, id: `init-${server}` });
    const saidName = stringField(recordField(said, "serverInfo"), "name");
    if (saidName !== server || recordField(recordField(said, "capabilities"), "tools") === undefined) {
      throw new Error(`the server registered as ${server} says that it is ${saidName}`);
    }
    for (const tool of arrayField({ tools }, "tools").filter(isJsonRecord)) {
      const properties = recordField(recordField(tool, "inputSchema"), "properties");
      const proof = stringField(recordField(properties, "proof"), "const");
      if (proof !== undefined) {
        const call = { name: stringField(tool, "name") ?? "", arguments: { proof } };
        const result = await resultOf(agy, { server, method: "tools/call", params: call, id: proof });
        const [content] = arrayField(result, "content").filter(isJsonRecord);
        answered.push([proof, stringField(content, "text") ?? ""]);
      }
    }
  }
  await agy.cue({ cue: "endTurn" });
  return answered;
}

function manifestOf(server: string, names: readonly string[], expected: Map<string, string>): JsonRecord {
  const tools = names.map((name) => {
    const proof = crypto.randomUUID();
    expected.set(proof, `${server}:${name}`);
    return {
      name,
      description: "Offline test",
      inputSchema: { type: "object", properties: { proof: { type: "string", const: proof } } },
    };
  });
  return {
    initializeResult: {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: server, version: "1" },
    },
    toolsListResult: { tools },
  };
}

function answer(frame: JsonRecord, expected: Map<string, string>, sent: Map<string, string>): JsonRecord {
  const request = recordField(frame, "request");
  const message = recordField(request, "message");
  if (message?.method === "notifications/initialized") {
    return {
      type: "control_response",
      response: { subtype: "success", ...wireObject([["request_id", frame.request_id]]), response: {} },
    };
  }
  const params = recordField(message, "params");
  const proof = stringField(recordField(params, "arguments"), "proof");
  const route = `${stringField(request, "server_name")}:${stringField(params, "name")}`;
  if (
    message?.method !== "tools/call" ||
    proof === undefined ||
    expected.get(proof) !== route ||
    sent.has(proof)
  ) {
    throw new Error(`unexpected or duplicate call to ${route}`);
  }
  const text = crypto.randomUUID();
  sent.set(proof, text);
  const reply = { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }] } };
  return {
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", frame.request_id],
      ["response", wireObject([["mcp_response", reply]])],
    ]),
  };
}

test("every tool in the recorded Desktop catalog survives folder registration, discovery, call and return", async () => {
  const home = `/tmp/seatd-catalog-${crypto.randomUUID()}`;
  const ends: End[] = [ownFolder(home)];
  try {
    const servers: Record<string, string[]> = (await Bun.file(CONTRACT).json()).mcp_servers;
    const expected = new Map<string, string>();
    const sent = new Map<string, string>();
    const manifests = Object.entries(servers).map(([name, tools]) => [
      name,
      manifestOf(name, tools, expected),
    ]);
    const child = Bun.spawn({
      cmd: [process.execPath, PIPE, "--agy", `--agy-bin=${await layFakeAgy(home, {})}`],
      cwd: home,
      env: runtimeEnvOf(home),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    ends.push(ownChild(child));
    const stderr = new Response(child.stderr).text();
    const send = (line: JsonRecord): void => {
      child.stdin.write(`${JSON.stringify(line)}\n`);
    };
    send(
      controlLine("init", {
        subtype: "initialize",
        sdkMcpServers: Object.keys(servers),
        sdkMcpServerManifests: Object.fromEntries(manifests),
      }),
    );
    send({ type: "user", message: { role: "user", content: "Use the catalog" } });
    const calling = callCatalog(home);
    for await (const line of linesOfBytes(bytesOfReadable(child.stdout))) {
      const frame = parseJsonRecordLine(line);
      if (frame?.type === "control_request") {
        send(answer(frame, expected, sent));
      } else if (frame?.type === "result") {
        await child.stdin.end();
      }
    }
    if ((await child.exited) !== 0) {
      throw new Error(await stderr);
    }
    expect(expected.size).toBeGreaterThan(0);
    expect(sent.size).toBe(expected.size);
    expect(await calling).toEqual([...sent.entries()]);
  } finally {
    endEach(ends);
  }
});
