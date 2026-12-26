// Two separate executables. Only the native counter gets the ledger path. It deliberately
// applies duplicates, so a second delivery cannot disappear behind adapter deduplication.
const PEER: string = import.meta.path;
const catalog = {
  adapter: "counter",
  revision: "1",
  interfaces: ["example/counter@1"],
  evidenceKinds: ["protocol"],
  actions: {
    add: { type: "object", required: ["delta"], properties: { delta: { type: "integer" } } },
  },
  facts: {
    total: {
      type: "object",
      required: ["key", "value"],
      properties: { key: { type: "string" }, value: { type: "integer" } },
    },
  },
} as const;

interface Request {
  readonly sequence: number;
  readonly generation: number;
  readonly kind: string;
  readonly action: { readonly id: string; readonly payload: { readonly delta: number } };
  readonly chunk: string;
}

async function adapter(): Promise<void> {
  await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
  let tail = "";
  for await (const line of console) {
    const request: Request = JSON.parse(line);
    const { sequence, generation, kind } = request;
    const input: string[] = [];
    const facts: unknown[] = [];
    if (kind === "action") {
      const { id, payload } = request.action;
      input.push(`${JSON.stringify({ key: id, increment: payload.delta })}\n`);
    }
    if (kind === "output") {
      const lines = (tail + request.chunk).split("\n");
      tail = lines.pop() ?? "";
      for (const result of lines) {
        const payload: unknown = JSON.parse(result);
        facts.push({
          id: `result-${sequence}-${facts.length}`,
          generation,
          revision: catalog.revision,
          parents: [],
          evidence: "protocol",
          name: "total",
          payload,
        });
      }
    }
    await Bun.stdout.write(`${JSON.stringify({ sequence, input, facts, outcome: "accepted" })}\n`);
  }
}

async function counter(path: string): Promise<void> {
  let value = 0;
  const ledger: string[] = [];
  for await (const line of console) {
    const { key, increment }: { key: string; increment: number } = JSON.parse(line);
    value += increment;
    ledger.push(JSON.stringify({ key, increment, value }));
    await Bun.write(path, ledger.join("\n"));
    await Bun.stdout.write(`${JSON.stringify({ key, value })}\n`);
  }
}

if (Bun.main === PEER) {
  const [, , path] = process.argv;
  if (path === undefined) {
    await adapter();
  } else {
    await counter(path);
  }
}

export { catalog, PEER };
