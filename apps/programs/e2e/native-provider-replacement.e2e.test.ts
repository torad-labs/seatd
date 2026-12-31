import { expect, test } from "bun:test";
import { managed } from "@seatd/client/seatd-client";
import type { PlainDaemon, PlainPlace } from "../../daemon/e2e/_plain-daemon.ts";
import { becomes } from "../../daemon/e2e/_real-daemon.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { cli, finished, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const conflict = /different|policy/iu;
const PEER = Bun.fileURLToPath(new URL("./_native-short-provider.ts", import.meta.url));

function program(
  home: string,
  revision: string,
  options?: { readonly shouldWait?: boolean; readonly lease?: "request" | "run" },
): string {
  const shouldWait = options?.shouldWait ?? false;
  let leaseOpt = "";
  if (options?.lease !== undefined) {
    leaseOpt = `lease:${JSON.stringify(options.lease)},`;
  }
  let feed = "";
  let admission = "caps:[client]";
  if (shouldWait) {
    feed = 'const feed=cap.stream("jobs",{source:"daemon-events",events:["spawned"]});';
    admission =
      'caps:[client,feed],requires:[{id:"ready",event:"spawned",producer:"jobs",generation:1,after:[]}]';
  }
  return `
import {cap,on,program,stop} from "@seatd/program";
const pool=cap.service("pool",{
  cmd:${JSON.stringify([process.execPath, PEER, revision, `${home}/builds`])},
  cwd:${JSON.stringify(home)},io:"jsonl",access:"shared",${leaseOpt}revision:${JSON.stringify(revision)},capacity:1,queue:1,
  actions:{build:{input:{},outcomes:{Built:{},Failed:{}}}}
});
const client=pool.client("worker",{use:["build"]});
${feed}
export default program({name:"build",${admission},rules:[
  on({when:"program.started",requests:[client.actions.build]},()=>client.actions.build({})),
  on({when:"Built",stops:["success"]},()=>stop("success")),
  on({when:"Failed",stops:["failure"]},()=>stop("failure"))
]});`;
}

async function run(
  place: PlainPlace,
  id: string,
  {
    revision,
    shouldWait = false,
    lease,
  }: { readonly revision: string; readonly shouldWait?: boolean; readonly lease?: "request" | "run" },
): Promise<unknown> {
  const path = `${place.home}/${id}.ts`;
  await Bun.write(path, program(place.home, revision, { shouldWait, ...(lease !== undefined && { lease }) }));
  return cli(place, "run", path, "build", "--id", id);
}

async function providerExit(daemon: PlainDaemon, launchKey: string): Promise<void> {
  await becomes("independent proof of provider exit", async () => {
    const found = await managed(daemon.host, { op: "inspect", launchKey });
    if (found.ok && ["exited", "settled"].includes(found.value.status)) {
      return found.value;
    }
  });
}

function listenForProvider(
  resources: AsyncDisposableStack,
  log: string,
  connected: (socket: Bun.Socket<undefined>) => void,
): void {
  const gate = Bun.listen<undefined>({
    unix: `${log}.gate`,
    socket: {
      data(socket: Bun.Socket<undefined>): void {
        connected(socket);
      },
    },
  });
  resources.defer(() => gate.stop(true));
}

test(
  "an actively leased provider is protected while its lease is live; once idle, a newer revision retires it automatically",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    const { home, root } = place;
    const log = `${home}/builds`;
    await Bun.write(log, "");
    const sockets: Bun.Socket<undefined>[] = [];
    listenForProvider(resources, log, (socket) => sockets.push(socket));
    using db = new WorkflowStore(`${root}/workflows.sqlite`);
    const rows = new Endpoints(db);

    await run(place, "held", { revision: "first", shouldWait: true, lease: "run" });
    const first = rows.readServiceEndpoint("pool");
    if (!first) {
      throw new Error("No original provider");
    }
    expect(rows.listServiceTickets("pool")).toHaveLength(1);
    await expect(run(place, "conflict", { revision: "second" })).rejects.toThrow(conflict);
    expect(rows.read("conflict")?.fault).toMatch(conflict);
    expect(rows.readServiceEndpoint("pool")?.key).toBe(first.key);

    expect((await daemon.host.spawn({ seat: "release-held", provider: "cat", workDir: home })).ok).toBe(true);
    const heldDone = await finished(daemon, "held");
    expect(heldDone.cut.disposition).toBe("success");
    expect(rows.listServiceTickets("pool")).toEqual([]);

    expect(await run(place, "replacement", { revision: "second" })).toMatchObject({
      cut: { disposition: "success" },
    });
    await providerExit(daemon, first.key);
    const replacement = rows.readServiceEndpoint("pool");
    if (!replacement) {
      throw new Error("Missing new provider");
    }
    expect(replacement.key).not.toBe(first.key);
    expect(replacement.live.binding.launch).not.toBe(first.live.binding.launch);
    await cli(place, "replay", "held");
    await cli(place, "replay", "replacement");
    const calls = (await Bun.file(log).text())
      .trim()
      .split("\n")
      .map((line): { id: string; revision: string; pid: number } => JSON.parse(line));
    expect(calls.map((call) => call.revision)).toEqual(["first", "second"]);
    expect(calls[0]?.pid).not.toBe(calls[1]?.pid);
    for (const sock of sockets) {
      sock.write("end");
    }
  },
  LIMIT_MS,
);

test(
  "an idle client with lease run reconnects to a compatible replacement without changing its admitted ticket",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    const { home, root } = place;
    const log = `${home}/builds`;
    await Bun.write(log, "");
    const ready = Promise.withResolvers<Bun.Socket<undefined>>();
    listenForProvider(resources, log, (socket) => ready.resolve(socket));
    using db = new WorkflowStore(`${root}/workflows.sqlite`);
    const rows = new Endpoints(db);
    const revision = "same";
    expect(await run(place, "warm", { revision, lease: "run" })).toMatchObject({
      cut: { disposition: "success" },
    });
    await run(place, "idle", { revision, shouldWait: true, lease: "run" });
    const prior = rows.readServiceEndpoint("pool");
    const [ticket] = rows.listServiceTickets("pool");
    if (!(prior && ticket)) {
      throw new Error("Missing idle provider or ticket");
    }
    expect((await snapshot(daemon, "idle")).cut.phase).toBe("waiting");
    (await ready.promise).write("end");
    await providerExit(daemon, prior.key);
    expect((await daemon.host.spawn({ seat: "release", provider: "cat", workDir: home })).ok).toBe(true);
    const done = await finished(daemon, "idle");
    expect(done.endpoint.fault).toBeUndefined();
    expect(done.cut.disposition).toBe("success");
    expect(done.history.entries.filter((entry) => entry.input.kind === "receipt")).toMatchObject([
      { input: { receipt: { request: { ticket: { id: ticket.ticketId } }, served: "same" } } },
    ]);
    const replacement = rows.readServiceEndpoint("pool");
    expect(replacement?.key).not.toBe(prior.key);
    expect(await run(place, "fresh", { revision, lease: "run" })).toMatchObject({
      cut: { disposition: "success" },
    });
    expect(rows.readServiceEndpoint("pool")?.key).toBe(replacement?.key);
    const calls = (await Bun.file(log).text())
      .trim()
      .split("\n")
      .map((line): { id: string; pid: number } => JSON.parse(line));
    const expectedBuilds = 3;
    expect(new Set(calls.map((call) => call.id)).size).toBe(expectedBuilds);
    expect(calls).toHaveLength(expectedBuilds);
    expect(calls[0]?.pid).not.toBe(calls[1]?.pid);
    expect(calls[1]?.pid).toBe(calls[2]?.pid);
    await cli(place, "replay", "idle");
  },
  LIMIT_MS,
);

function twoStepRequestProgram(home: string, namespace: string, workerScript: string): string {
  return `
import {awakeable,cap,cluster,on,port,scope,stop} from "@seatd/program";
const Stepped=port<{epoch:number,pid:number}>("Stepped",{epoch:"number",pid:"number"});
const Resume=port("resume",{key:"string"});
const gpu=cap.service("gpu",{
  access:"shared",revision:"v1",capacity:1,queue:2,cwd:${JSON.stringify(home)},io:"stdio",
  cmd:${JSON.stringify([process.execPath, workerScript, `${home}/steps`])},
  actions:{
    step:{
      input:{epoch:"number",isWarmup:"boolean"},
      outcomeField:"event",
      timeoutMs:15000,
      stdio:{argv:["epoch","isWarmup"],env:{STEP_EPOCH:"epoch"},parseLastJsonLine:true},
      outcomes:{Stepped:Stepped.schema,Failed:{}}
    }
  }
});
const trainer=gpu.client("trainer",{use:["step"],namespace:${JSON.stringify(namespace)}});
export default cluster("train",{
  seats:{},clients:{trainer},wires:[],budget:{maxActions:6,maxWallMs:60000},
  scopes:[scope.keyed("turn",{keyField:"key",policy:"replace-by-key",events:["resume"]})],
  rules:[
    on({when:"program.started",requests:[trainer.actions.step]},()=>trainer.actions.step({epoch:1,isWarmup:true})),
    on({when:Stepped,wakes:[Resume],stops:["success","failure"]},ev=>ev.epoch===2?stop("success"):awakeable(Resume,{deadlineMs:45000,onExpire:stop("failure")})),
    on({when:Resume,requests:[trainer.actions.step]},()=>trainer.actions.step({epoch:2,isWarmup:false})),
    on({when:"Failed",stops:["failure"]},()=>stop("failure"))
  ]
});`;
}

test(
  "default per-request cap.service leases share capacity 1 across parked runs and replay multi-call stdio outcomeField steps",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { place } = daemon;
    const { home, root } = place;
    const ledger = `${home}/steps`;
    const workerScript = `${home}/gpu-stdio-worker.ts`;
    await Bun.write(ledger, "");
    await Bun.write(
      workerScript,
      `
const [ledger, epochArg, warmupArg] = Bun.argv.slice(2);
const served = process.env.PROGRAM_SNAPSHOT ?? "v1";
const client = process.env.PROGRAM_CLIENT ?? "";
const epoch = Number(epochArg);
console.log("[GPU] loading batch epoch=" + process.env.STEP_EPOCH + " warmup=" + warmupArg);
const prior = await Bun.file(ledger).text();
await Bun.write(ledger, prior + JSON.stringify({ client, epoch, warmup: warmupArg, pid: process.pid }) + "\\n");
console.log(JSON.stringify({ event: "Stepped", epoch, pid: process.pid, served }));
`,
    );
    await Bun.write(`${home}/alpha.ts`, twoStepRequestProgram(home, "alpha", workerScript));
    await Bun.write(`${home}/beta.ts`, twoStepRequestProgram(home, "beta", workerScript));
    using db = new WorkflowStore(`${root}/workflows.sqlite`);
    const rows = new Endpoints(db);

    await cli(place, "run", `${home}/alpha.ts`, "--id", "alpha");
    expect((await snapshot(daemon, "alpha")).cut.phase).toBe("waiting");
    expect(rows.listServiceTickets("gpu")).toEqual([]);

    await cli(place, "run", `${home}/beta.ts`, "--id", "beta");
    expect((await snapshot(daemon, "beta")).cut.phase).toBe("waiting");
    expect(rows.listServiceTickets("gpu")).toEqual([]);

    await daemon.host.programs.keyed({
      id: "beta",
      scope: "turn",
      key: "go-beta",
      event: "resume",
      payload: { key: "go-beta" },
    });
    expect((await finished(daemon, "beta")).cut.disposition).toBe("success");

    await daemon.host.programs.keyed({
      id: "alpha",
      scope: "turn",
      key: "go-alpha",
      event: "resume",
      payload: { key: "go-alpha" },
    });
    expect((await finished(daemon, "alpha")).cut.disposition).toBe("success");

    const steps = (await Bun.file(ledger).text())
      .trim()
      .split("\n")
      .map((line): { client: string; epoch: number; warmup: string; pid: number } => JSON.parse(line));
    expect(steps).toMatchObject([
      { client: "alpha", epoch: 1, warmup: "true" },
      { client: "beta", epoch: 1, warmup: "true" },
      { client: "beta", epoch: 2, warmup: "false" },
      { client: "alpha", epoch: 2, warmup: "false" },
    ]);
    await cli(place, "replay", "alpha");
    await cli(place, "replay", "beta");
  },
  LIMIT_MS,
);
