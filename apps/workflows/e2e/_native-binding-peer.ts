/** A stateful line service and a minimal conversational peer. Neither speaks the managed protocol. */
const [protocol, ledger] = Bun.argv.slice(2);
if (!ledger) {
  throw new Error("Expected a private ledger");
}
let serial = 0;

async function parked(path: string, answer: string): Promise<void> {
  await Bun.connect<undefined>({
    unix: path,
    socket: {
      open(socket: Bun.Socket<undefined>): void {
        socket.write("ready");
      },
      data(): void {
        process.stdout.write(answer);
      },
      close(): void {
        // Only the fixture owner closes the gate, after both clients leave.
        process.exit(0);
      },
    },
  });
}
function frame(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

for await (const line of console) {
  const { id, name, method, client, params } = JSON.parse(line);
  if (protocol === "grader") {
    const prior = await Bun.file(ledger).text();
    await Bun.write(ledger, `${prior}${frame({ id, name, pid: process.pid })}`);
    const answer = frame({ id, outcome: "Scored", fields: { score: 1 }, served: "r1" });
    if (client.namespace === "pause") {
      await parked(`${ledger}.gate`, answer);
    } else {
      await Bun.stdout.write(answer);
    }
  } else if (protocol === "lines") {
    serial += 1;
    const prior = await Bun.file(ledger).text();
    await Bun.write(
      ledger,
      `${prior}${frame({ name, serial, pid: process.pid, namespace: client?.namespace })}`,
    );
    let outcome = "Built";
    if (name === "hold") {
      outcome = "Resumed";
    }
    const answer = frame({
      id,
      outcome,
      fields: { serial, pid: process.pid },
      served: "r1",
    });
    if (name === "hold" && client.namespace === "keeper") {
      await parked(`${ledger}.gate`, answer);
    } else {
      await Bun.stdout.write(answer);
    }
  } else {
    let result: unknown;
    if (method === "initialize") {
      result = { protocolVersion: 1 };
    } else if (method === "session/new") {
      result = { sessionId: "review" };
    } else if (method === "session/prompt") {
      if (protocol === "paused" && serial === 0) {
        serial += 1;
        const resume = Promise.withResolvers<void>();
        const socket = await Bun.connect<undefined>({
          unix: ledger,
          socket: {
            open(link: Bun.Socket<undefined>): void {
              link.write("prompt");
            },
            data(): void {
              resume.resolve();
            },
          },
        });
        await resume.promise;
        socket.end();
      }
      if (JSON.stringify(params.prompt).includes("finish review")) {
        await Bun.write(`${ledger}.reviewed`, "finished");
      }
      await Bun.stdout.write(
        frame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reviewed" } },
          },
        }),
      );
      result = { stopReason: "end_turn" };
    } else {
      throw new Error("Unexpected conversational request");
    }
    await Bun.stdout.write(frame({ jsonrpc: "2.0", id, result }));
  }
}
