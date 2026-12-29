import type { Receipt, Request } from "../src/run/reactions.policy.ts";
import { runToolAdapter, type ToolAction, toolCatalog } from "./_cluster-capabilities.ts";

const PEER: string = import.meta.path;

interface Delivery {
  readonly id: string;
  readonly request: Request;
}

function translate({ id, name, payload }: ToolAction): Delivery {
  const { run, operation, action } = payload.request;
  const expected = Bun.CryptoHasher.hash("sha256", JSON.stringify([run, operation]), "hex");
  if (name !== action || id !== expected || payload.id !== id) {
    throw new Error("Unexpected delivery identity");
  }
  return payload;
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
    await runToolAdapter(toolCatalog("printer", ["typeset", "publish"]), "result", translate);
  } else {
    await printer(path);
  }
}

export { PEER };
