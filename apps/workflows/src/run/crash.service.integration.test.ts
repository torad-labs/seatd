import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { planOf, WAIT } from "./_fixtures.ts";
import { advance } from "./advance.machine.ts";
import { Coordinator } from "./coordinator.service.ts";
import { newRun } from "./graph.machine.ts";

const LIMIT_MS = 30_000;
const ENTRY = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));

function pending(root: string): string {
  // A real external receipt committed while its response is held open.
  return `const {id} = JSON.parse(await Bun.stdin.text());
const response = await fetch(${JSON.stringify(root)}, {method:"POST",body:id});
await Bun.write(Bun.stdout, await response.text());`;
}

function prepare(code: string, database: string): string {
  const plan = planOf({
    work: {
      ...WAIT,
      kind: "activity",
      effect: "reconcile",
      deadlineMs: LIMIT_MS,
      outcomes: ["accepted"],
      artifact: { code, sha256: Bun.CryptoHasher.hash("sha256", code, "hex") },
      edges: [{ outcome: "accepted", target: "done" }],
    },
  });
  const at = Date.now();
  const run = newRun(plan, { id: "interrupted", at });
  advance(run, at);
  {
    using store = new WorkflowStore(database);
    store.create(run);
  }
  const [effect] = run.effects;
  if (effect === undefined) {
    throw new Error("missing prepared effect");
  }
  return effect.id;
}

test(
  "SIGKILL after external actuation cannot replay an irreversible activity",
  async () => {
    using dir = replayDirectory();
    const accepted = Promise.withResolvers<string>();
    const held = Promise.withResolvers<Response>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request: Request): Promise<Response> {
        accepted.resolve(await request.text());
        return await held.promise;
      },
    });
    const database = `${dir.path}/workflows.sqlite`;
    const code = pending(server.url.toString());
    const id = prepare(code, database);
    const child = Bun.spawn([process.execPath, ENTRY, "--root", dir.path], {
      env: {},
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    try {
      const exited = child.exited.then(async () => {
        if (child.signalCode === null) {
          accepted.reject(new Error(await new Response(child.stderr).text()));
        }
      });
      expect(await accepted.promise).toBe(id);
      child.kill("SIGKILL");
      await exited;
    } finally {
      held.resolve(Response.json({ outcome: "accepted", output: {} }));
      await server.stop(true);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
    using reopened = new WorkflowStore(database);
    const coordinator = new Coordinator(reopened, dir.path);
    coordinator.tick();
    await Promise.all(coordinator.tasks);
    await coordinator.stop();
    const resumed = reopened.read("interrupted");
    expect(resumed.accepted).toEqual([]);
    expect(resumed.effects).toMatchObject([{ state: "uncertain", id }]);
    expect(resumed.cases).toMatchObject([{ reason: "interrupted activity needs reconciliation" }]);
  },
  LIMIT_MS,
);

test(
  "cancellation kills helpers holding the artifact host's output pipes",
  async () => {
    using dir = replayDirectory();
    const entered = Promise.withResolvers<void>();
    const disconnected = Promise.withResolvers<void>();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request: Request): Promise<Response> {
        request.signal.addEventListener("abort", () => disconnected.resolve(), { once: true });
        entered.resolve();
        await disconnected.promise;
        return new Response("closed");
      },
    });
    const database = `${dir.path}/workflows.sqlite`;
    const helper = `await fetch(${JSON.stringify(server.url.toString())});`;
    const code = `await Bun.spawn([process.execPath,"-e",${JSON.stringify(helper)}], {
    stdin: "ignore", stdout: "inherit", stderr:"inherit",
  }).exited;`;
    prepare(code, database);
    using store = new WorkflowStore(database);
    const coordinator = new Coordinator(store, dir.path);
    try {
      coordinator.tick();
      await entered.promise;
      await coordinator.stop();
      await disconnected.promise;
      expect(store.read("interrupted").effects[0]?.state).toBe("uncertain");
    } finally {
      disconnected.resolve();
      await server.stop(true);
      await coordinator.stop();
    }
  },
  LIMIT_MS,
);
