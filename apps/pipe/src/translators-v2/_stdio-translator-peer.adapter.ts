// Standalone stdio translator executable for integration tests. Imports no project code.
const requirements = {
  translator: "stdio-peer",
  requiredInterfaces: ["conversation@1"],
  optionalInterfaces: ["progress@1"],
  requiredActions: ["input"],
  optionalActions: [],
};

const TRANSLATOR_PEER_PATH: string = import.meta.path;

if (Bun.main === TRANSLATOR_PEER_PATH) {
  const [, , mode]: string[] = process.argv;
  if (mode === "bad-requirements") {
    await Bun.stdout.write("{}\n");
  } else {
    await Bun.stdout.write(`${JSON.stringify(requirements)}\n`);
  }
  let sessionId = "";
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim().length > 0) {
        const request = JSON.parse(line);
        const { sequence, kind } = request;
        const frames: string[] = [];
        const actions: unknown[] = [];
        if (kind === "open") {
          sessionId = String(request.sessionId ?? "");
        } else if (kind === "stream" && request.event?.kind === "fact") {
          const { fact } = request.event;
          if (fact.name === "turnEnded") {
            frames.push(`${JSON.stringify({ peer: "reply", sessionId, reply: fact.payload.reply })}\n`);
          }
        } else if (kind === "client") {
          const parsed = JSON.parse(request.line);
          if (typeof parsed.say === "string") {
            actions.push({ id: `peer-${sequence}`, name: "input", payload: { text: parsed.say } });
          }
        }
        if (mode === "fail-closed" && kind === "stream" && request.event?.kind === "closed") {
          await Bun.stdout.write("{}\n");
        } else {
          await Bun.stdout.write(`${JSON.stringify({ sequence, frames, actions })}\n`);
        }
      }
    }
  }
}

export { TRANSLATOR_PEER_PATH };
