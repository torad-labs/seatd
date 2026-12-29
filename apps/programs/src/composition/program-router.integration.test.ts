import { expect, test } from "bun:test";
import type { ProgramPlan } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { client } from "../control/client.adapter.ts";
import type { History, Request } from "../run/reactions.policy.ts";

const source = `
import { program, on, reduce } from "@seatd/program/program";
export default program({
 name:"fabric", initial:{roll:"",ready:false},
 reducers:[
 reduce({id:"pin",when:"program.started"},{roll:"subject"}),
 reduce({id:"measure",when:"fabric.measured"},{ready:"dry"})],
 rules:[
 on({id:"start",when:"program.started"},({request})=>request("sample",{name:"roll"})),
 on({id:"grade",when:"fabric.measured"},({choose,stop,request})=>
 choose("ready",{yes:stop("success"),no:request("sample",{name:"roll"})})),
 on({id:"discard",when:"fabric.torn"},({stop})=>stop("failure"))]
});`;
const contract = {
  scope: "mill",
  proof: "fabric.measured",
  limit: 3,
  effects: {
    sample: {
      input: { name: "string" },
      outcomes: { "fabric.measured": { dry: "boolean" }, "fabric.torn": {} },
    },
  },
};
const objective: {
  action: string;
  timeoutMs: number;
  contract: typeof contract;
  duties: { id: string; action: string; after: string[] }[];
} = {
  action: "sample",
  timeoutMs: 60_000,
  contract,
  duties: [{ id: "label", action: "stamp", after: [] }],
};
const wet = { application: "a", outcome: "fabric.measured", fields: { dry: false } };
const dry = { application: "b", outcome: "fabric.measured", fields: { dry: true } };
const complete = { application: "c", outcome: "check.passed" };

async function build(dir: string): Promise<string[]> {
  const entry = `${dir}/program.ts`;
  const spec = `${dir}/objective.json`;
  const path = `${dir}/compiled.json`;
  await Bun.write(entry, source);
  await Bun.write(spec, JSON.stringify(objective));
  await client(["build", entry, "--spec", spec, "-o", path]);
  return [path, "--spec", spec];
}

test("build once, vary only observations, and replay through the workflow client without dispatch", async () => {
  using dir = replayDirectory();
  const plan = await build(dir.path);
  expect(await client(["check", ...plan])).toMatchObject({
    ok: true,
    subscriptions: { "fabric.torn": "mill" },
  });
  const fixture = `${dir.path}/fixture.json`;
  const trace = `${dir.path}/trace.json`;
  for (const reports of [
    [dry, complete],
    [wet, dry, complete],
  ]) {
    await Bun.write(fixture, JSON.stringify({ subject: "blue", reports }));
    const history: History = JSON.parse(JSON.stringify(await client(["test", ...plan, fixture])));
    const sends = history.entries.filter((row) => row.input.kind === "dispatch");
    expect(sends).toHaveLength(reports.length);
    expect(sends[0]?.cut.request?.payload).toContain('"name":"blue"');
    await Bun.write(trace, JSON.stringify(history));
    expect(await client(["replay", ...plan, trace])).toMatchObject({
      disposition: "success",
      values: { roll: "blue", ready: true },
    });
  }
});

function operation(value: unknown): Request {
  const result: { dispatch?: Request } = JSON.parse(JSON.stringify(value));
  if (!result.dispatch) {
    throw new Error("No dispatch");
  }
  return result.dispatch;
}

test("recover the first receipt, resume only settlement on reopen and keep an exact operation fence", async () => {
  using dir = replayDirectory();
  const plan = await build(dir.path);
  const root = ["--program-root", dir.path];
  const start = ["run", ...plan, "blue", "--id", "lot", ...root];
  const request = operation(await client(start));
  expect(request.family).toBe("sample");
  await client(["init", ...root]);
  await client(["init", ...root]);
  expect(await client(start)).not.toHaveProperty("dispatch");
  const receipt = `${dir.path}/receipt.json`;
  await Bun.write(receipt, JSON.stringify({ ...dry, request }));
  const stamp = operation(await client(["recover", "lot", receipt, ...root]));
  expect(stamp.action).toBe("stamp");
  expect(stamp.operation).not.toBe(request.operation);
  expect(await client(["answer", "lot", receipt, ...root])).not.toHaveProperty("dispatch");
  expect(await client(["show", "lot", ...root])).toMatchObject({ cut: { phase: "sent", proof: "b" } });
  await Bun.write(receipt, JSON.stringify({ ...complete, request: stamp }));
  expect(await client(["answer", "lot", receipt, ...root])).toMatchObject({
    cut: { disposition: "success" },
  });
  expect(await client(["replay", "lot", ...root])).toMatchObject({ disposition: "success" });
});

test("a missing receiver result cannot dispatch again and a weaker objective cannot be smuggled into admission", async () => {
  using dir = replayDirectory();
  const plan = await build(dir.path);
  const root = ["--program-root", dir.path];
  await client(["init", ...root]);
  await client(["run", ...plan, "blue", "--id", "lot", ...root]);
  expect(await client(["recover", "lot", ...root])).toMatchObject({ cut: { disposition: "uncertain" } });
  const pinned = `${dir.path}/objective.json`;
  await Bun.write(pinned, JSON.stringify({ ...objective, duties: [] }));
  await expect(client(["run", ...plan, "red", "--id", "other", ...root])).rejects.toThrow("objective");
  expect(await client(["list", ...root])).toEqual(["lot"]);
});

test("an uncovered producer outcome and an unreachable proof are rejected by build", async () => {
  using dir = replayDirectory();
  const plan = await build(dir.path);
  const entry = `${dir.path}/program.ts`;
  const spec = `${dir.path}/objective.json`;
  await Bun.write(entry, source.replace("fabric.torn", "fabric.wrong"));
  await expect(client(["build", entry, "--spec", spec])).rejects.toThrow("undeclared");
  await Bun.write(entry, source.replace('"success"', '"failure"'));
  await expect(client(["build", entry, "--spec", spec])).rejects.toThrow("unreachable");
  expect(await client(["check", ...plan])).toMatchObject({ ok: true });
});

test("the new writer cannot claim a graph root or a copied unfinished graph", async () => {
  using original = replayDirectory();
  using target = replayDirectory();
  const root = ["--program-root", target.path];
  using graph = new WorkflowStore(`${original.path}/workflows.sqlite`);
  const legacy = {
    id: "legacy",
    digest: "legacy-digest",
    status: "running",
    plan: { version: 1, name: "legacy" },
    effects: [{ id: "e1", state: "intended", cleanup: "none" }],
    cases: [],
  };
  graph.db.run("INSERT INTO plans VALUES (?, ?)", [legacy.digest, JSON.stringify(legacy.plan)]);
  graph.db.run("INSERT INTO runs VALUES (?, 1, ?, ?, ?, 0)", [
    legacy.id,
    legacy.digest,
    legacy.status,
    JSON.stringify(legacy),
  ]);
  await expect(client(["list", "--program-root", original.path])).rejects.toThrow("Not an isolated");
  await expect(client(["init", "--program-root", original.path])).rejects.toThrow("Not an isolated");
  await client(["drain-copy", original.path, ...root]);
  expect(await client(["archive", "legacy", ...root])).toMatchObject({ id: "legacy", status: "running" });
  await expect(client(["list", ...root])).rejects.toThrow("Drain");
  expect(graph.list().map((row) => row.id)).toEqual(["legacy"]);
});

test("ordinary reports cannot use the reserved settlement budget, including after a duplicate", async () => {
  using dir = replayDirectory();
  const plan = await build(dir.path);
  const root = ["--program-root", dir.path];
  await client(["init", ...root]);
  const first = operation(await client(["run", ...plan, "blue", "--id", "lot", ...root]));
  const file = `${dir.path}/answer.json`;
  await Bun.write(file, "null");
  await expect(client(["recover", "lot", file, ...root])).rejects.toThrow("Expected application receipt");
  const answer = ["answer", "lot", file, ...root];
  await Bun.write(file, JSON.stringify({ ...wet, request: first }));
  const second = operation(await client(answer));
  expect(await client(answer)).not.toHaveProperty("dispatch");
  await Bun.write(file, JSON.stringify({ ...dry, request: first }));
  await expect(client(answer)).rejects.toThrow("Conflicting");
  await Bun.write(file, JSON.stringify({ ...wet, application: "second", request: second }));
  const third = operation(await client(answer));
  await Bun.write(file, JSON.stringify({ ...wet, application: "third", request: third }));
  expect(await client(answer)).toMatchObject({ cut: { phase: "closed", disposition: "exhausted" } });
  expect(await client(["replay", "lot", ...root])).toMatchObject({ disposition: "exhausted" });
});

test("a history larger than its plan still replays against the original plan", async () => {
  using dir = replayDirectory();
  const plan = await build(dir.path);
  const fixture = `${dir.path}/case.json`;
  const trace = `${dir.path}/trace.json`;
  const size = 200_000;
  await Bun.write(fixture, JSON.stringify({ subject: "w".repeat(size), reports: [dry, complete] }));
  const history = await client(["test", ...plan, fixture]);
  await Bun.write(trace, JSON.stringify(history));
  expect(await client(["replay", ...plan, trace])).toMatchObject({ disposition: "success" });
});

test("offline runs cannot claim a batch, an internal item run or an invalid host ID", async () => {
  using dir = replayDirectory();
  const plan = await build(dir.path);
  const root = ["--program-root", dir.path];
  await client(["init", ...root]);
  {
    using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
    const compiled: ProgramPlan = await Bun.file(`${dir.path}/compiled.json`).json();
    new Batches(store).admit("lot", compiled, {
      version: 1,
      capacity: 1,
      maxActions: 3,
      slots: [{ id: "one", subject: "blue" }],
    });
  }
  const start = ["run", ...plan, "blue", ...root, "--id"];
  const tooLong = 102;
  for (const id of ["batch:private", ".hidden", "a".repeat(tooLong)]) {
    await expect(client([...start, id])).rejects.toThrow("invalid run id");
  }
  await expect(client([...start, "lot"])).rejects.toThrow("belongs to a batch");
  expect(await client(["list", ...root])).toEqual([]);
  expect(await client([...start, "1.other-lot"])).toHaveProperty("dispatch");
});

/** Runs the program client as a person does, on the store in `root`, and gives how it ended and what it said. */
async function seatd(root: string, words: readonly string[]): Promise<{ exitCode: number; stderr: string }> {
  const entry = `${import.meta.dir}/../main.ts`;
  const asked = [process.execPath, "--no-install", entry, "client", ...words, "--program-root", root];
  const child = Bun.spawn(asked, { stdout: "ignore", stderr: "pipe" });
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  return { exitCode, stderr };
}

test("a run this store never admitted says so, and how to see what is there or start it", async () => {
  using dir = replayDirectory();
  expect(await seatd(dir.path, ["init"])).toMatchObject({ exitCode: 0 });
  const said =
    "No run ghost in this store: it was never admitted here, or it was archived, so there is nothing of it to read or recover. seatd list shows the runs this store has; seatd run with --id ghost starts it";
  for (const action of ["reconcile", "show"]) {
    const answer = await seatd(dir.path, [action, "ghost"]);
    expect(answer.exitCode).not.toBe(0);
    expect(answer.stderr).toContain(said);
  }
  expect(await seatd(dir.path, ["list"])).toMatchObject({ exitCode: 0 });
});
