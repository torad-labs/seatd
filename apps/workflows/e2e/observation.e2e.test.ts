import { expect, test } from "bun:test";
import { buildWorkflow } from "@seatd/workflow/compiler";
import type { WorkflowCase, WorkflowPlan } from "@seatd/workflow/plan";
import { bootPlainDaemon, plainPlace, removePlace } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { respond } from "../src/control/commands.service.ts";
import { exchange, serve } from "../src/control/socket.adapter.ts";
import { advance, expire } from "../src/run/advance.machine.ts";
import { Coordinator } from "../src/run/coordinator.service.ts";
import { newRun, stopRun } from "../src/run/graph.machine.ts";
import { simulate } from "../src/run/simulation.service.ts";

const PIPE = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const LIMIT = 30_000;

async function build(directory: string, source: string): Promise<WorkflowPlan> {
  const script = `${directory}.ts`;
  const reader = { source, directory, deadline: "1m", fact: "processExited" };
  await Bun.write(
    script,
    [
      'import { flow, human, observe, pipeFacts, workflow } from "@seatd/workflow";',
      `const done = observe("exit", ${JSON.stringify(reader)});`,
      'const gate = human("review", { role: "reviewer", protects: [done.output.payload, pipeFacts(done)], deadline: "1m" });',
      'export default workflow("external", flow(done, gate), { translator: { interfaces: ["process@1"] } });',
    ].join("\n"),
  );
  return await buildWorkflow(script);
}

function start(store: WorkflowStore, id: string, plan: WorkflowPlan): void {
  const at = Date.now();
  const run = newRun(plan, { id, at });
  advance(run, at);
  store.create(run);
}

async function tick(store: WorkflowStore, root: string): Promise<void> {
  const coordinator = new Coordinator(store, root);
  coordinator.tick();
  await Promise.all(coordinator.tasks);
  await coordinator.stop();
  const faults = store.list().flatMap(({ id }) => store.read(id).effects.flatMap(({ fault }) => fault ?? []));
  if (faults.length > 0) {
    throw new Error(faults.join(", "));
  }
}

interface LivePipe extends AsyncDisposable {
  echo(line: string): Promise<string>;
  finish(): Promise<number>;
}

function launch(directory: string): LivePipe {
  const command = [
    process.execPath,
    PIPE,
    "--root",
    `${directory}-absent`,
    "--stream-v2",
    directory,
    "--",
    "/bin/cat",
  ];
  const env: Record<string, string> = {};
  env.PATH = "/bin:/usr/bin";
  env.HOME = `${directory}-home`;
  const child = Bun.spawn(command, {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = child.stdout.getReader();
  async function echo(line: string): Promise<string> {
    child.stdin.write(line);
    await child.stdin.flush();
    const { value } = await reader.read();
    if (value === undefined) {
      throw new Error(await new Response(child.stderr).text());
    }
    return new TextDecoder().decode(value);
  }
  return {
    echo,
    async finish(): Promise<number> {
      await child.stdin.end();
      return await child.exited;
    },
    async [Symbol.asyncDispose](): Promise<void> {
      if (child.exitCode === null) {
        child.kill();
        await child.exited;
      }
      reader.releaseLock();
    },
  };
}

test(
  "the observer resumes after a deadline without dropping facts committed on the first attempt",
  async () => {
    using dir = replayDirectory();
    const directory = `${dir.path}/retry`;
    await using pipe = launch(directory);
    expect(await pipe.echo("ready\n")).toBe("ready\n");
    const { source } = await Bun.file(`${directory}/identity.json`).json();
    const plan = await build(directory, source);
    const node = Object.values(plan.nodes).find((step) => step.kind === "observe");
    if (node === undefined) {
      throw new Error("missing reader");
    }
    const database = `${dir.path}/retry.sqlite`;
    {
      using store = new WorkflowStore(database);
      start(store, "watch", { ...plan, nodes: { ...plan.nodes, exit: { ...node, attempts: 2 } } });
      await tick(store, dir.path);
      const [first] = store.read("watch").effects;
      if (first === undefined) {
        throw new Error("missing first read");
      }
      expect(store.events("watch", first.id).map((event) => event.fact)).toEqual(["processStarted"]);
      store.update("watch", (graph) => expire(graph, first.deadline));
    }
    expect(await pipe.finish()).toBe(0);
    using reopened = new WorkflowStore(database);
    await tick(reopened, dir.path);
    const run = reopened.read("watch");
    expect(run.effects).toHaveLength(2);
    expect(run.effects[1]?.facts?.map((event) => event.fact)).toEqual(["processStarted", "processExited"]);
    expect(run.cases[0]?.inputs[1]).toEqual(run.effects[1]?.facts);
  },
  LIMIT,
);

test(
  "the cursor excludes old exits and the reader rejects a changed registration",
  async () => {
    using dir = replayDirectory();
    const directory = `${dir.path}/closed`;
    await using pipe = launch(directory);
    expect(await pipe.echo("prepare\n")).toBe("prepare\n");
    expect(await pipe.finish()).toBe(0);
    const { source, lastSeq } = await Bun.file(`${directory}/identity.json`).json();
    const plan = await build(directory, source);
    const node = Object.values(plan.nodes).find((step) => step.kind === "observe");
    if (node === undefined) {
      throw new Error("missing reader");
    }
    using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    start(store, "after", { ...plan, nodes: { ...plan.nodes, exit: { ...node, after: lastSeq } } });
    await tick(store, dir.path);
    expect(store.read("after").accepted).toBeEmpty();
    expect(store.read("after").cases[0]?.reason).toContain("closed");
    await Bun.write(`${directory}/launch-1`, "broken\n{}");
    start(store, "corrupt", plan);
    await tick(store, dir.path);
    expect(store.read("corrupt").accepted).toBeEmpty();
    expect(store.read("corrupt").cases[0]?.reason).toContain("registration");
  },
  LIMIT,
);

test(
  "host inspection of a late subscription shows mandatory exits, not filtered process starts",
  async () => {
    using dir = replayDirectory();
    const directory = `${dir.path}/late`;
    await using pipe = launch(directory);
    expect(await pipe.echo("done\n")).toBe("done\n");
    expect(await pipe.finish()).toBe(0);
    const { source } = await Bun.file(`${directory}/identity.json`).json();
    const plan = { ...(await build(directory, source)), translator: {} };
    const place = await plainPlace("private");
    const { root } = place;
    const daemon = await bootPlainDaemon(place);
    try {
      const proof = { token: daemon.token, id: "late" };
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const coordinator = new Coordinator(store, root);
      const path = `${root}/workflows.sock`;
      using _server = serve(path, (request, authenticated) => respond(coordinator, request, authenticated));
      expect(await exchange(path, { ...proof, action: "run", plan })).toMatchObject({ ok: true });
      coordinator.tick();
      await Promise.all(coordinator.tasks);
      expect(await exchange(path, { ...proof, action: "show" })).toMatchObject({
        ok: true,
        reply: { effects: [{ source, facts: [{ fact: "processExited" }], prompts: [] }] },
      });
      expect(store.read("late").effects[0]?.facts?.map((event) => event.fact)).toEqual(["processExited"]);
      await coordinator.stop();
    } finally {
      await daemon.close();
      await removePlace(place);
    }
  },
  LIMIT,
);

test(
  "an unrelated live pipe remains under its owner's control through cancellation and restart",
  async () => {
    using dir = replayDirectory();
    const directory = `${dir.path}/live`;
    const database = `${dir.path}/workflows.sqlite`;
    await using pipe = launch(directory);
    expect(await pipe.echo("first\n")).toBe("first\n");
    const { source } = await Bun.file(`${directory}/identity.json`).json();
    const plan = await build(directory, source);
    {
      using store = new WorkflowStore(database);
      start(store, "watch", plan);
      start(store, "cancel", plan);
      await tick(store, dir.path);
      const run = store.read("watch");
      expect(run.accepted).toBeEmpty();
      expect(run.effects[0]).toMatchObject({ kind: "observe", state: "fenced", source });
      expect(run.effects[0]?.bundle).toBeUndefined();
      expect(run.effects[0]?.session).toBeUndefined();
      store.update("cancel", (graph) => stopRun(graph, { status: "cancelled" }));
      expect(store.read("cancel").effects[0]?.cleanup).toBeUndefined();
    }
    expect(await pipe.echo("still mine\n")).toBe("still mine\n");
    expect(await pipe.finish()).toBe(0);
    const journal = Bun.file(`${directory}/journal.ndjson`);
    const ndjson = await journal.text();
    using reopened = new WorkflowStore(database);
    start(reopened, "foreign", await build(directory, "another-source"));
    await tick(reopened, dir.path);
    expect(reopened.read("cancel").accepted).toBeEmpty();
    expect(reopened.read("foreign").cases[0]?.reason).toContain("registration");
    const run = reopened.read("watch");
    expect(run.effects[0]?.cleanup).toBeUndefined();
    expect(run.accepted).toHaveLength(1);
    const [accepted] = run.accepted;
    if (accepted === undefined) {
      throw new Error("missing observed exit");
    }
    expect(accepted.output).toMatchObject({ source, fact: "processExited", payload: { code: 0 } });
    expect(run.cases[0]?.inputs[1]).toMatchObject([{ fact: "processStarted" }, { fact: "processExited" }]);
    expect(await journal.text()).toBe(ndjson);
    const fact = { node: "exit", outcome: "accepted", output: accepted.output, observation: { ndjson } };
    const approve = { node: "review", outcome: "approved", output: { approved: true }, role: "reviewer" };
    const fixture: WorkflowCase = {
      name: "exit",
      terminal: "end",
      effects: ["exit"],
      facts: [fact, approve],
    };
    expect(simulate(plan, fixture).status).toBe("end");
    const wrong = { ...fact, output: { ...fact.output, seq: 1 } };
    expect(() => simulate(plan, { ...fixture, facts: [wrong, approve] })).toThrow("differs");
  },
  LIMIT,
);
