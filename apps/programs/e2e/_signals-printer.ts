import type { Receipt, Request } from "../src/run/reactions.types.ts";

const PRINTER: string = import.meta.path;
const NARROW = 7;

interface Impression {
  readonly receipt: Receipt;
  readonly paper: string;
}

// The adapter forwards requests. Only the printer has the draft and writes the actual impression.
async function print(path: string): Promise<void> {
  let draft = "";
  for await (const line of console) {
    const { id, request }: { id: string; request: Request } = JSON.parse(line);
    const application = crypto.randomUUID();
    let paper = "";
    let receipt: Receipt;
    if (request.action === "typeset") {
      const job: { arguments: { title: string } } = JSON.parse(request.payload);
      draft = job.arguments.title;
      receipt = { request, application, outcome: "prepared", fields: { wide: draft.length > NARROW } };
    } else {
      const job: { arguments: Record<"wide", boolean> } = JSON.parse(request.payload);
      paper = draft;
      if (!job.arguments.wide) {
        paper = draft.slice(0, NARROW);
      }
      receipt = { request, application, outcome: "printed", fields: {} };
    }
    const previous = await Bun.file(path).text();
    await Bun.write(path, `${previous}${JSON.stringify({ receipt, paper })}\n`);
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

if (Bun.main === PRINTER) {
  const [, , path] = process.argv;
  if (!path) {
    throw new Error("Expected printer ledger");
  }
  await print(path);
}

export type { Impression };
export { PRINTER };
