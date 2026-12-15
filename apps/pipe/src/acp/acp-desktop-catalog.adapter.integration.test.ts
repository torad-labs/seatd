import { afterAll, expect, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import { type End, endEach, endOwned, ownChild, ownFolder } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { bytesOfReadable, linesOfBytes } from "./acp-files.adapter.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";

afterAll(endOwned);
const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const CONTRACT = new URL("../../../../fixtures/desktop-cli-protocol/protocol-contract.json", import.meta.url);

// Use the default agy launch, including its private MCP folder and setup prompt. The agent learns the
// proof value only from the tool schema. The reply is minted on the Desktop side after the actual call.
const AGENT = `#!/usr/bin/env bun
let catalog;
async function rpc(server,id,method,params) {
  const response = await fetch(server.url, {
    method:"POST", headers:{...server.headers,"Content-Type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0", id, method, params}),
  });
  if (method === "initialize") {
    const session = response.headers.get("mcp-session-id");
    if (!session) throw Error("no negotiated session");
    server.headers["mcp-session-id"] = session;
  }
  if (id === undefined) {
    if (response.status !== 202) throw Error("notification not accepted");
    return;
  }
  const reply = await response.json();
  if (reply.id !== id) throw Error("incorrect reply id");
  return reply.result;
}
async function discover() {
  for (const [index,arg] of process.argv.entries()) {
    if (arg !== "--add-dir") continue;
    const file = Bun.file(process.argv[index+1]+"/.agents/mcp_config.json");
    if (!(await file.exists())) continue;
    const entries = [];
    for (const [name,server] of Object.entries((await file.json()).mcpServers)) {
      const init = await rpc(server,"init-"+name,"initialize",{
        protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"agent",version:"1"}
      });
      await rpc(server,undefined,"notifications/initialized",{});
      const listing = await rpc(server,"list-"+name,"tools/list",{});
      for (const tool of listing.tools) {
        const proof = tool.inputSchema?.properties?.proof?.const;
        if (proof) {
          if (init.serverInfo.name !== name || !init.capabilities.tools) throw Error("wrong registered server");
          entries.push({server, name:tool.name, proof});
        }
      }
    }
    return entries;
  }
  throw Error("no folder");
}
for await (const line of console) {
  const {id,method} = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "session/prompt") {
    if (!catalog) catalog = await discover();
    else {
      const results = [];
      for (const {server,name,proof} of catalog) {
        const result = await rpc(server,proof,"tools/call",{name,arguments:{proof}});
        results.push([proof,result.content[0].text]);
      }
      await Bun.write("results", JSON.stringify(results));
    }
  }
  console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:1,sessionId:"agent",stopReason:"end_turn"}}));
}
`;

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
    await Bun.write(`${home}/agy`, AGENT);
    await Bun.$`chmod 700 ${home}/agy`.quiet();
    const env = runtimeEnvOf(home);
    env.PATH = `${home}:${env.PATH}`;
    const child = Bun.spawn({
      cmd: [process.execPath, PIPE, "--acp", "--agy-reads=off"],
      cwd: home,
      env,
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
    expect(await Bun.file(`${home}/results`).json()).toEqual([...sent.entries()]);
  } finally {
    endEach(ends);
  }
});
