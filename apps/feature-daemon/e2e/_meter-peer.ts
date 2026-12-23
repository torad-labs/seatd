// An ACP protocol edge. All attribution, metering and journaling are the production launcher's.
const METER_PEER: string = import.meta.path;
const CONTEXT = { sessionUpdate: "usage_update", used: 9000, size: 200_000 };
const decoder = new TextDecoder();
let tail = "";
function reply(id: number, result: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
function receive(line: string): void {
  const { method, id } = JSON.parse(line);
  if (method === "initialize") {
    reply(id, { protocolVersion: 1 });
  } else if (method === "session/new") {
    reply(id, { sessionId: "meter" });
  } else if (method === "session/prompt") {
    const params = { sessionId: "meter", update: CONTEXT };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params })}\n`);
    reply(id, { stopReason: "end_turn", usage: { totalTokens: 37 } });
  }
}
if (Bun.main === METER_PEER) {
  process.stdin.on("data", (chunk: Uint8Array) => {
    const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
    tail = lines.pop() ?? "";
    for (const line of lines) {
      receive(line);
    }
  });
}

export { METER_PEER };
