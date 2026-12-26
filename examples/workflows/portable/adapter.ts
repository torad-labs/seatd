import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";

const command: PayloadSchema = {
  type: "object",
  required: ["id", "request"],
  properties: { id: { type: "string" }, request: { type: "object" } },
};
const catalog: AdapterCatalog = {
  adapter: "lamp",
  revision: "1",
  interfaces: ["example/lamp@1"],
  evidenceKinds: ["protocol"],
  actions: { inspect: command, reset: command, step: command, episode: command, learn: command },
  facts: {
    application: {
      type: "object",
      required: ["id", "receipt"],
      properties: { id: { type: "string" }, receipt: { type: "object" } },
    },
  },
};

interface Frame {
  readonly sequence: number;
  readonly generation: number;
  readonly kind: string;
  readonly chunk: string;
  readonly action: {
    readonly id: string;
    readonly name: string;
    readonly payload: { id: string; request: { action: string; run: string; operation: string } };
  };
}

function inputFor({ id, name, payload }: Frame["action"]): string {
  const { run, operation, action } = payload.request;
  const expected = Bun.CryptoHasher.hash("sha256", JSON.stringify([run, operation]), "hex");
  if (id !== expected || id !== payload.id || name !== action) {
    throw new Error("Mismatched lamp operation");
  }
  return `${JSON.stringify(payload)}\n`;
}

await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
let partial = "";
for await (const line of console) {
  const frame: Frame = JSON.parse(line);
  const { sequence, generation } = frame;
  const input: string[] = [];
  const facts: unknown[] = [];
  if (frame.kind === "action") {
    input.push(inputFor(frame.action));
  }
  if (frame.kind === "output") {
    const lines = (partial + frame.chunk).split("\n");
    partial = lines.pop() ?? "";
    for (const record of lines) {
      facts.push({
        id: `reading-${sequence}-${facts.length}`,
        generation,
        revision: catalog.revision,
        parents: [],
        evidence: "protocol",
        name: "application",
        payload: JSON.parse(record),
      });
    }
  }
  await Bun.stdout.write(`${JSON.stringify({ sequence, input, facts, outcome: "accepted" })}\n`);
}
