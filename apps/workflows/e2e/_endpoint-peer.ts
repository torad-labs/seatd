import type { AdapterCatalog, PayloadSchema } from "@seatd/protocol/pipe-interfaces.types";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";

const PEER: string = import.meta.path;
const command: PayloadSchema = {
  type: "object",
  required: ["id", "request"],
  properties: { id: { type: "string" }, request: { type: "object" } },
};
const catalog: AdapterCatalog = {
  adapter: "printer",
  revision: "1",
  interfaces: ["example/printer@1"],
  evidenceKinds: ["protocol"],
  actions: { typeset: command, publish: command },
  facts: {
    application: {
      type: "object",
      required: ["id", "receipt"],
      properties: { id: { type: "string" }, receipt: { type: "object" } },
    },
  },
};

interface Delivery {
  readonly id: string;
  readonly request: Request;
}
interface Frame {
  readonly sequence: number;
  readonly generation: number;
  readonly kind: string;
  readonly action: { id: string; name: string; payload: Delivery };
  readonly chunk: string;
}

function translate({ id, name, payload }: Frame["action"]): string {
  const { run, operation, action } = payload.request;
  const expected = Bun.CryptoHasher.hash("sha256", JSON.stringify([run, operation]), "hex");
  if (name !== action || id !== expected || payload.id !== id) {
    throw new Error("Unexpected delivery identity");
  }
  return `${JSON.stringify(payload)}\n`;
}

async function adapter(): Promise<void> {
  await Bun.stdout.write(`${JSON.stringify(catalog)}\n`);
  let tail = "";
  for await (const line of console) {
    const frame: Frame = JSON.parse(line);
    const { sequence, generation } = frame;
    const input: string[] = [];
    if (frame.kind === "action") {
      input.push(translate(frame.action));
    }
    const facts: unknown[] = [];
    if (frame.kind === "output") {
      const lines = (tail + frame.chunk).split("\n");
      tail = lines.pop() ?? "";
      for (const result of lines) {
        const payload: unknown = JSON.parse(result);
        facts.push({
          id: `result-${sequence}-${facts.length}`,
          generation,
          revision: catalog.revision,
          parents: [],
          evidence: "protocol",
          name: "application",
          payload,
        });
      }
    }
    await Bun.stdout.write(`${JSON.stringify({ sequence, input, facts, outcome: "accepted" })}\n`);
  }
}

// Only the native process can publish its own draft. The ledger survives a second launch.
async function printer(path: string): Promise<void> {
  let draft = "";
  for await (const line of console) {
    const { id, request }: Delivery = JSON.parse(line);
    const application = crypto.randomUUID();
    let receipt: Receipt;
    if (request.action === "typeset") {
      const details: { arguments: { title: string } } = JSON.parse(request.payload);
      draft = application;
      const fields = { heading: details.arguments.title.toUpperCase() };
      receipt = { request, application, outcome: "draft.ready", fields };
    } else {
      const details: { dependencies: { application: string }[] } = JSON.parse(request.payload);
      const matches = draft !== "" && details.dependencies[0]?.application === draft;
      let outcome = "check.failed";
      if (matches) {
        outcome = "check.passed";
      }
      receipt = { request, application, outcome };
      draft = "";
    }
    const prior = await Bun.file(path).text();
    await Bun.write(path, `${prior}${JSON.stringify(receipt)}\n`);
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

if (Bun.main === PEER) {
  const [, , path] = process.argv;
  if (path === undefined) {
    await adapter();
  } else {
    await printer(path);
  }
}

export { PEER };
