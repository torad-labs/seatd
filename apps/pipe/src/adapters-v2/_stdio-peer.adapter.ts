// Separate program used by the integration test. It has no access to host modules.
const catalog = {
  adapter: "peer",
  revision: "1",
  interfaces: ["progress@1"],
  facts: { progress: { type: "object" } },
  actions: { run: { type: "object" } },
  evidenceKinds: ["protocol"],
};
const PEER_PATH: string = import.meta.path;
if (Bun.main === PEER_PATH) {
  const [, , mode]: string[] = process.argv;
  if (mode === "bad") {
    await Bun.stdout.write("{}\n");
  }
  await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
  for await (const chunk of Bun.stdin.stream()) {
    const line = new TextDecoder().decode(chunk);
    const request = JSON.parse(line);
    const { sequence, generation, kind } = request;
    const input: string[] = [];
    const facts: unknown[] = [];
    if (kind === "action") {
      input.push(`${JSON.stringify(request.action.payload)}\n`);
    }
    if (kind === "output") {
      let name = "progress";
      if (mode === "unknown") {
        name = "unknown";
      }
      facts.push({
        name,
        id: String(sequence),
        parents: [],
        generation,
        revision: "1",
        evidence: "protocol",
        payload: { metric: "step", value: Number(request.chunk) },
      });
    }
    await Bun.stdout.write(`${JSON.stringify({ sequence, input, facts, outcome: "accepted" })}\n`);
  }
}

export { PEER_PATH };
