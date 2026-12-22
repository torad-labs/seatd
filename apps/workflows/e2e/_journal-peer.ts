// Protocol edge for the documented cases. The launcher, adapter, translator,
// ledger and journal writer are the same programs used for a normal launch.
const answer: string | undefined = process.argv[2];
const sessionId = "recorded";
const decoder = new TextDecoder();
let tail = "";
let waiting: number | undefined;

function reply(id: number): void {
  send({
    method: "session/update",
    params: {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
    },
  });
  send({ id, result: { stopReason: "end_turn" } });
  process.stdin.pause();
}

function send(frame: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
}

function fail(error: unknown): void {
  process.stdin.pause();
  process.exitCode = 1;
  process.stderr.write(String(error));
}

function checkRecovery(request: { reason?: string; prompt: string }): void {
  if (
    process.argv.at(-1) === "resolve" &&
    !(
      request.reason?.includes("build output already exists") &&
      request.prompt.includes('"output":{') &&
      request.prompt.includes("cannot be run again")
    )
  ) {
    throw new Error("missing failure diagnostic or resolver contract");
  }
}

function receive(line: string): void {
  const { method, id, params, result } = JSON.parse(line);
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1 } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    const request = JSON.parse(params.prompt[0].text);
    if (typeof request.requestId !== "string" || !Array.isArray(request.inputs)) {
      throw new Error("expected a workflow brief");
    }
    checkRecovery(request);
    if (process.argv.at(-1) === "hold") {
      // Never answers. Whoever wants its launcher gone finds it here.
      void Bun.write("launcher.pid", `${process.ppid}\n`).catch(fail);
      return;
    }
    if (process.argv.at(-1) !== "permission") {
      reply(id);
      return;
    }
    if (request.prompt === "resume") {
      void Bun.file("approved.txt")
        .text()
        .then((value) => {
          if (value !== "seen") {
            throw new Error("workspace was replaced");
          }
          reply(id);
        })
        .catch(fail);
      return;
    }
    waiting = id;
    send({
      id: "grant",
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "check" },
        options: [{ kind: "allow_once", optionId: "yes" }],
      },
    });
  } else if (id === "grant" && result.outcome.optionId === "yes" && waiting !== undefined) {
    const requestId = waiting;
    void Bun.write("approved.txt", "seen")
      .then(() => reply(requestId))
      .catch(fail);
  }
}

process.stdin.on("data", (chunk: Uint8Array) => {
  const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
  tail = lines.pop() ?? "";
  for (const line of lines) {
    receive(line);
  }
});
