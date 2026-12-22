// Protocol edge for the documented cases. The launcher, adapter, translator,
// ledger and journal writer are the same programs used for a normal launch.
const answer: string | undefined = process.argv[2];
const sessionId = "recorded";
const LOOK_MS = 10;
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

/** Answers, and so ends, once its folder has `go`. */
async function whenLetGo(id: number): Promise<void> {
  await Bun.write("launcher.pid", `${process.ppid}\n`);
  while (!(await Bun.file("go").exists())) {
    await Bun.sleep(LOOK_MS);
  }
  reply(id);
}

function begin(id: number, request: { readonly prompt: string }): void {
  const does = process.argv.at(-1);
  if (does === "hold") {
    // Never answers. Whoever wants its launcher gone finds it here.
    void Bun.write("launcher.pid", `${process.ppid}\n`).catch(fail);
  } else if (does === "wait") {
    void whenLetGo(id).catch(fail);
  } else if (does !== "permission") {
    reply(id);
  } else if (request.prompt === "resume") {
    void resume(id).catch(fail);
  } else {
    ask(id);
  }
}

/** The second turn finds what the first was allowed to leave. */
async function resume(id: number): Promise<void> {
  if ((await Bun.file("approved.txt").text()) !== "seen") {
    throw new Error("workspace was replaced");
  }
  reply(id);
}

function ask(id: number): void {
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
    begin(id, request);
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
