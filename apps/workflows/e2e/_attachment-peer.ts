import { changed } from "../src/run/endpoint-wait.adapter.ts";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";
import { type Application, limit } from "./_batch-peer.ts";

const PRESS: string = import.meta.path;
const WIDTH = 12;

interface Delivery {
  readonly id: string;
  readonly request: Request;
}

interface Copy {
  readonly subject: string;
  readonly evidence?: readonly { fact: { reference: string } }[];
}

// The publisher reads the actual sheet by the reference carried on the parent's request.
async function publish(home: string, copy: Copy): Promise<"check.passed" | "check.failed"> {
  const reference = copy.evidence?.[0]?.fact.reference;
  if (reference?.startsWith("artifact:")) {
    return "check.failed";
  }
  const sheet = await Bun.file(`${home}/${reference}.sheet`).text();
  if (sheet === copy.subject.toUpperCase() && sheet.length <= WIDTH) {
    return "check.passed";
  }
  return "check.failed";
}

async function apply(home: string, request: Request): Promise<Receipt> {
  const start = Date.now();
  const copy: Copy = JSON.parse(request.payload);
  const application = crypto.randomUUID();
  let outcome = "check.passed";
  if (request.action === "typeset") {
    await Bun.write(`${home}/${application}.sheet`, copy.subject.toUpperCase());
  } else {
    outcome = await publish(home, copy);
  }
  const receipt = { request, application, outcome };
  const row: Application = { start, subject: copy.subject, receipt };
  await Bun.write(`${home}/${application}.json`, JSON.stringify(row));
  await Bun.write(`${home}/${application}.applied`, copy.subject);
  return receipt;
}

async function press(home: string, action: string): Promise<void> {
  for await (const line of console) {
    const { id, request }: Delivery = JSON.parse(line);
    if (request.action !== action) {
      throw new Error("Wrong press operation");
    }
    const receipt = await apply(home, request);
    if (action === "typeset") {
      await changed(home, limit(), async () => {
        if (await Bun.file(`${home}/release`).exists()) {
          return true;
        }
      });
    }
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

if (Bun.main === PRESS) {
  const [, , home, action] = process.argv;
  if (!(home && action)) {
    throw new Error("Expected a print directory and operation");
  }
  await press(home, action);
}

export { PRESS };
