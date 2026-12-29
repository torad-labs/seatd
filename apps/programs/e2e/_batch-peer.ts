import { changed, type Limit } from "../src/run/endpoint-wait.adapter.ts";
import type { Receipt, Request } from "../src/run/reactions.policy.ts";

const CHECKER: string = import.meta.path;
const WAIT_MS = 20_000;
const APPLIED_SUFFIX = /\.applied$/u;

interface Application {
  readonly start: number;
  readonly subject: string;
  readonly receipt: Receipt;
}

interface Delivery {
  readonly id: string;
  readonly request: Request;
}

function limit(ms: number = WAIT_MS): Limit {
  return { deadline: Date.now() + ms, signal: new AbortController().signal };
}

// Only the native checker writes here. Every delivery creates a new file, even for a repeated key.
async function apply(home: string, request: Request): Promise<Application> {
  const start = Date.now();
  const { subject }: { subject: string } = JSON.parse(request.payload);
  const application = crypto.randomUUID();
  const receipt = { request, application, outcome: "check.failed" };
  const row = { start, subject, receipt };
  await Bun.write(`${home}/${application}.json`, JSON.stringify(row));
  await Bun.write(`${home}/${application}.applied`, subject);
  return row;
}

async function ledger(home: string): Promise<Application[]> {
  const rows: Application[] = [];
  for await (const name of new Bun.Glob("*.applied").scan({ cwd: home })) {
    const path = name.replace(APPLIED_SUFFIX, ".json");
    rows.push(await Bun.file(`${home}/${path}`).json());
  }
  return rows;
}

async function waitForRelease(home: string, gate: string, ms?: number): Promise<void> {
  await changed(home, limit(ms), async () => {
    if (await Bun.file(`${home}/${gate}`).exists()) {
      return true;
    }
  });
}

async function check(home: string, mode: string): Promise<void> {
  for await (const line of console) {
    const { id, request }: Delivery = JSON.parse(line);
    const { receipt, subject } = await apply(home, request);
    if (mode !== "loss" || subject === "copper-0") {
      await waitForRelease(home, "release");
    } else {
      await waitForRelease(home, "start");
    }
    if (mode === "missing") {
      return;
    }
    const replies = [{ id, receipt }];
    if (mode === "conflict") {
      replies.push({ id, receipt: { ...receipt, outcome: "check.passed" } });
    }
    await Bun.write(`${home}/${receipt.application}.end`, String(Date.now()));
    await Bun.stdout.write(replies.map((reply) => `${JSON.stringify(reply)}\n`).join(""));
  }
}

if (Bun.main === CHECKER) {
  const [, , home, mode] = process.argv;
  if (!(home && mode)) {
    throw new Error("Expected a ledger directory and delivery mode");
  }
  await check(home, mode);
}

function applied(home: string, count: number): Promise<Application[]> {
  return changed(home, limit(), async () => {
    const rows = await ledger(home);
    if (rows.length >= count) {
      return rows;
    }
  });
}

async function peak(home: string, rows: readonly Application[]): Promise<number> {
  const spans = await Promise.all(
    rows.map(async ({ start, receipt }) => {
      const end = Number(await Bun.file(`${home}/${receipt.application}.end`).text());
      return { start, end };
    }),
  );
  return Math.max(
    ...spans.map(({ start }) => spans.filter((span) => span.start <= start && span.end >= start).length),
  );
}

export type { Application, Delivery };
export { applied, CHECKER, ledger, limit, peak, waitForRelease };
