import { afterAll, expect, test } from "bun:test";
import { controlLine } from "./_acp-fake.ts";
import { type End, endEach, endOwned, ownChild, ownFolder } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { bytesOfReadable, linesOfBytes } from "./acp-files.adapter.ts";
import { parseJsonRecordLine, recordField, stringField, wireObject } from "./acp-json.policy.ts";

afterAll(endOwned);
const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

// No in-process bridge or agent stub. Only the two peers speak test data; neither shares state with the translator.
const PEER = `#!/usr/bin/env bun
const send = frame => console.log(JSON.stringify({jsonrpc:"2.0", ...frame}));
let server;
async function rpc(id, method, params) {
  const response = await fetch(server.url, {
    method:"POST", headers:{...server.headers,"Content-Type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0", id, method, params}),
  });
  return await response.json();
}
for await (const line of console) {
  const {method,id,params} = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "session/new") {
    const target = params.mcpServers.find(s => s.name === "editor");
    server = {url:target.url,headers:Object.fromEntries(target.headers.map(h => [h.name,h.value]))};
  }
  if (method === "session/prompt") {
    const first = await rpc(1,"tools/list",{});
    const second = await rpc(2,"tools/list",{cursor:first.result.nextCursor});
    const tool = second.result.tools[0];
    const args = {name:tool.name, arguments:{tag:tool.inputSchema.properties.tag.const}};
    const good = await rpc("good","tools/call",args);
    const wrong = await rpc("wrong","tools/call",args);
    const denied = await rpc("denied","tools/call",args);
    await Bun.write("received.json", JSON.stringify({good,wrong,denied}));
  }
  send({id,result:{protocolVersion:1, sessionId:"peer", stopReason:"end_turn"}});
}
`;

function desktopAnswer(frame: JsonRecord, token: string): JsonRecord {
  const request = recordField(frame, "request");
  if (request?.server_name !== "editor") {
    throw new Error("Desktop received a call for a different server");
  }
  const message = recordField(request, "message");
  const id = message?.id;
  const outer = wireObject([["request_id", frame.request_id]]);
  if (id === "denied") {
    return { type: "control_response", response: { ...outer, subtype: "error", error: "Action refused" } };
  }
  let reply: JsonRecord;
  if (message?.method === "tools/list" && recordField(message, "params")?.cursor === "more") {
    const inputSchema = { type: "object", properties: { tag: { const: token } } };
    reply = { jsonrpc: "2.0", id, result: { tools: [{ name: "inspect", inputSchema }] } };
  } else {
    const params = recordField(message, "params");
    if (message?.method !== "tools/call" || params?.name !== "inspect") {
      throw new Error("Desktop expected the discovered tool");
    }
    const received = stringField(recordField(params, "arguments"), "tag");
    if (typeof received !== "string") {
      throw new Error("Tool argument did not reach Desktop");
    }
    let answeredId = id;
    if (id === "wrong") {
      answeredId = "another-call";
    }
    reply = {
      jsonrpc: "2.0",
      id: answeredId,
      result: { content: [{ type: "text", text: `read:${received}` }] },
    };
  }
  return {
    type: "control_response",
    response: { ...outer, subtype: "success", response: wireObject([["mcp_response", reply]]) },
  };
}

async function runPeer(home: string, ends: End[], token: string): Promise<void> {
  const peer = `${home}/peer`;
  await Bun.write(peer, PEER);
  await Bun.$`chmod 700 ${peer}`.quiet();
  const child = Bun.spawn({
    cmd: [process.execPath, PIPE, "--acp", `--acp-bin=${peer}`, "--agy-reads=off"],
    cwd: home,
    env: runtimeEnvOf(home),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  ends.push(ownChild(child));
  const stderr = new Response(child.stderr).text();
  const send = (frame: JsonRecord): void => {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  };
  send(
    controlLine("init", {
      subtype: "initialize",
      sdkMcpServers: ["editor"],
      sdkMcpServerManifests: {
        editor: { toolsListResult: { tools: [{ name: "first" }], nextCursor: "more" } },
      },
    }),
  );
  send({ type: "user", message: { role: "user", content: "Inspect" } });
  for await (const line of linesOfBytes(bytesOfReadable(child.stdout))) {
    const frame = parseJsonRecordLine(line);
    if (frame?.type === "control_request") {
      send(desktopAnswer(frame, token));
    } else if (frame?.type === "result") {
      await child.stdin.end();
    }
  }
  if ((await child.exited) !== 0) {
    throw new Error(await stderr);
  }
}

test("a second-page Desktop tool reaches the ACP process with its schema, reply and correlated failures", async () => {
  const home = `/tmp/seatd-mcp-stream-${crypto.randomUUID()}`;
  const ends: End[] = [ownFolder(home)];
  const token = crypto.randomUUID();
  try {
    await runPeer(home, ends, token);
    const result: unknown = await Bun.file(`${home}/received.json`).json();
    expect(result).toMatchObject({
      good: { id: "good", result: { content: [{ type: "text", text: `read:${token}` }] } },
      wrong: { id: "wrong", error: { message: expect.stringContaining("unmatched") } },
      denied: { id: "denied", error: { message: "Action refused" } },
    });
  } finally {
    endEach(ends);
  }
});
