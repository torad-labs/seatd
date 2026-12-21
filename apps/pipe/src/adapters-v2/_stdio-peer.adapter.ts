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
const promptCatalog: Record<string, unknown> = {
  ...catalog,
  interfaces: ["prompt@1", "progress@1"],
  facts: { ...catalog.facts, promptOpened: { type: "object" }, promptSettled: { type: "object" } },
};
function retirement(kind: string, generation: number, mode: string): unknown[] {
  const identity = { prompt: "p", kind: "permission", native: "q", call: "tool" };
  const base = { generation: 1, revision: "1", evidence: "protocol", parents: [] };
  if (kind === "initialize") {
    return [{ ...base, id: "o", name: "promptOpened", payload: { ...identity, owner: "me" } }];
  }
  const lost = {
    ...base,
    id: "s",
    name: "promptSettled",
    parents: ["o"],
    payload: { ...identity, outcome: "lost" },
  };
  const next = { ...base, generation, id: "n", name: "progress", payload: { metric: "step", value: 1 } };
  if (mode === "reverse") {
    return [next, lost];
  }
  if (mode === "foreign") {
    return [{ ...lost, generation: 2 }, next];
  }
  return [lost, next];
}
if (Bun.main === PEER_PATH) {
  const [, , mode]: string[] = process.argv;
  if (mode === "bad") {
    await Bun.stdout.write("{}\n");
  }
  const isRetiring = mode === "retire" || mode === "reverse" || mode === "foreign";
  if (isRetiring) {
    await Bun.stdout.write(`${JSON.stringify(promptCatalog)}\n`);
  } else {
    await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
  }
  for await (const chunk of Bun.stdin.stream()) {
    const line = new TextDecoder().decode(chunk);
    const request = JSON.parse(line);
    const { sequence, generation, kind } = request;
    const input: string[] = [];
    const facts: unknown[] = [];
    if (isRetiring) {
      facts.push(...retirement(kind, generation, mode));
    }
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
    let outcome = "accepted";
    if (mode === "unconfirmed" && kind === "initialize") {
      outcome = "uncertain";
    }
    await Bun.stdout.write(`${JSON.stringify({ sequence, input, facts, outcome })}\n`);
  }
}

export { PEER_PATH };
