/** A stateful line service and a minimal conversational peer. Neither speaks the managed protocol. */
const [protocol, ledger] = Bun.argv.slice(2);
if (!ledger) {
  throw new Error("Expected a private ledger");
}
let serial = 0;

async function parked(path: string, answer: string): Promise<void> {
  await Bun.connect({
    unix: path,
    socket: {
      open(socket) {
        socket.write("ready");
      },
      data() {
        process.stdout.write(answer);
      },
      close() {
        // Only the fixture owner closes the gate, after both clients leave.
        process.exit(0);
      },
    },
  });
}
for await (const line of console) {
  const { id, name, method, client, params } = JSON.parse(line);
  if (protocol === "lines") {
    serial += 1;
    const prior = await Bun.file(ledger).text();
    await Bun.write(ledger, prior + JSON.stringify({ name, serial, pid: process.pid }) + "\n");
    const answer =
      JSON.stringify({
        id,
        outcome: name === "hold" ? "Resumed" : "Built",
        fields: { serial, pid: process.pid },
        served: "r1",
      }) + "\n";
    if (name === "hold" && client.namespace === "keeper") {
      await parked(ledger + ".gate", answer);
    } else {
      await Bun.stdout.write(answer);
    }
    continue;
  }
  let result: unknown;
  if (method === "initialize") {
    result = { protocolVersion: 1 };
  } else if (method === "session/new") {
    result = { sessionId: "review" };
  } else if (method === "session/prompt") {
    if (JSON.stringify(params.prompt).includes("finish review")) {
      await Bun.write(ledger + ".reviewed", "finished");
    }
    await Bun.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reviewed" } },
        },
      }) + "\n",
    );
    result = { stopReason: "end_turn" };
  } else {
    throw new Error("Unexpected conversational request");
  }
  await Bun.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
