import type { Request as Action } from "../src/run/reactions.policy.ts";

const ENTRY: string = import.meta.path;
const URL_BASE = "http://preview.local";
const SLOTS = 2;

interface Job {
  readonly pid: number;
  readonly request: Action;
  readonly subject: string;
}

interface Ledger {
  readonly pid: number;
  readonly arrivals: Job[];
  readonly active: string[];
  readonly withdrawn: string[];
  readonly completed: string[];
}

async function preview(unix: string): Promise<void> {
  for await (const line of console) {
    const { id, request }: { id: string; request: Action } = JSON.parse(line);
    const { subject }: { subject: string } = JSON.parse(request.payload);
    const body = JSON.stringify({ pid: process.pid, request, subject });
    const response = await fetch(URL_BASE, { unix, body, method: "POST" });
    if (!response.ok) {
      throw new Error(await response.text());
    }
    const receipt: unknown = await response.json();
    await Bun.stdout.write(`${JSON.stringify({ id, receipt })}\n`);
  }
}

function arrival(events: Map<string, PromiseWithResolvers<Job>>, subject: string): PromiseWithResolvers<Job> {
  const event = events.get(subject) ?? Promise.withResolvers<Job>();
  events.set(subject, event);
  return event;
}

interface Renders {
  arrivals: Job[];
  completed: string[];
  active: Map<string, PromiseWithResolvers<Response>>;
}

async function finish({ arrivals, completed, active }: Renders, served: string): Promise<void> {
  for await (const subject of console) {
    if (subject === "") {
      return;
    }
    const gate = active.get(subject);
    const job = arrivals.find((entry) => entry.subject === subject);
    if (!(gate && job)) {
      throw new Error(`No active preview for ${subject}`);
    }
    active.delete(subject);
    completed.push(subject);
    const application = `render-${subject}`;
    gate.resolve(Response.json({ application, request: job.request, served, outcome: "check.passed" }));
  }
}

// Only the owner, via stdin, can unblock a render. Clients have separate live connections.
async function provide(unix: string, served: string, owner: string): Promise<void> {
  const arrivals: Job[] = [];
  const withdrawn: string[] = [];
  const completed: string[] = [];
  const active = new Map<string, PromiseWithResolvers<Response>>();
  const events = new Map<string, PromiseWithResolvers<Job>>();
  const listener = Bun.serve({
    unix,
    async fetch(message: Request, server: Bun.Server<undefined>): Promise<Response> {
      server.timeout(message, 0);
      if (message.method === "GET") {
        if (message.headers.get("authorization") !== owner) {
          return new Response("Private ledger", { status: 403 });
        }
        const subject = new URL(message.url).searchParams.get("subject");
        if (subject !== null) {
          return Response.json(await arrival(events, subject).promise);
        }
        const state = { pid: process.pid, arrivals, active: [...active.keys()], withdrawn, completed };
        return Response.json(state);
      }
      const job: Job = JSON.parse(await message.text());
      arrivals.push(job);
      arrival(events, job.subject).resolve(job);
      const { subject } = job;
      if (active.size >= SLOTS || active.has(subject)) {
        return new Response("Excess preview", { status: 409 });
      }
      const gate = Promise.withResolvers<Response>();
      active.set(subject, gate);
      message.signal.addEventListener("abort", () => {
        if (active.delete(subject)) {
          withdrawn.push(subject);
          gate.resolve(new Response("Disconnected"));
        }
      });
      return await gate.promise;
    },
  });
  await Bun.stdout.write("ready\n");
  await finish({ arrivals, active, completed }, served);
  await listener.stop(true);
}

interface Provider extends AsyncDisposable {
  readonly unix: string;
  readonly pid: number;
  ledger(): Promise<Ledger>;
  arrival(subject: string): Promise<Job>;
  finish(subject: string): Promise<void>;
}

async function provider(home: string, revision: string): Promise<Provider> {
  const unix = `${home}/${revision}.sock`;
  const authorization = crypto.randomUUID();
  const env: Record<string, string> = {};
  env.HOME = home;
  env.PREVIEW_OWNER = authorization;
  const child = Bun.spawn([process.execPath, ENTRY, unix, revision], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env,
  });
  const reader = child.stdout.getReader();
  const ready = await reader.read();
  reader.releaseLock();
  if (ready.done) {
    throw new Error(`Preview provider exited at startup: ${await child.exited}`);
  }
  return {
    unix,
    pid: child.pid,
    async arrival(subject: string): Promise<Job> {
      const url = new URL(URL_BASE);
      url.searchParams.set("subject", subject);
      const response = await fetch(url, { unix, headers: { authorization } });
      return JSON.parse(await response.text());
    },
    async ledger(): Promise<Ledger> {
      const response = await fetch(URL_BASE, { unix, headers: { authorization } });
      return JSON.parse(await response.text());
    },
    async finish(subject: string): Promise<void> {
      child.stdin.write(`${subject}\n`);
      await child.stdin.flush();
    },
    async [Symbol.asyncDispose](): Promise<void> {
      await child.stdin.end();
      const status = await child.exited;
      if (status !== 0) {
        throw new Error(`Preview provider exited with ${status}`);
      }
    },
  };
}

if (Bun.main === ENTRY) {
  const [, , unix, revision] = process.argv;
  if (unix === undefined) {
    throw new Error("Expected a private preview socket");
  }
  if (revision === undefined) {
    await preview(unix);
  } else {
    const owner = process.env.PREVIEW_OWNER;
    if (!owner) {
      throw new Error("Missing ledger owner");
    }
    await provide(unix, revision, owner);
  }
}

export type { Job, Provider };
export { ENTRY, provider };
