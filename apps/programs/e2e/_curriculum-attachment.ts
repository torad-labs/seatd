import { connectPrograms } from "@seatd/client/program-client";
import type { Capability, CheckObjective, Source } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { Broker } from "../src/adapters/sqlite/broker.sqlite.ts";
import type { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { runConfinedOs } from "../src/run/confined-os.adapter.ts";
import { BROKER_RPC } from "./_confined-k3.ts";
import { PEER } from "./_curriculum-peer.ts";

const CHILD_MS = 30_000;
const CLEANUP_MS = 5000;
const PORT = "exercise";
const ACTIONS = ["reset", "apply", "recheck"];
const BUILDER: string = `
import { readSync, writeSync } from "node:fs";
const fd = Number(process.env.SEATD_BROKER_FD);
if (!Number.isInteger(fd) || fd < 3) throw Error("Missing broker channel");
${BROKER_RPC.join("\n")}
const claim = rpc({op:"claim"});
if (!claim.ok) throw Error(claim.error);
const {files,sockets,unit,reverse} = JSON.parse(process.argv[2]);
for (const file of files) {
  try { await Bun.file(file).text(); throw Error("Unexpected file access"); }
  catch (e) { if (!["EACCES","EPERM","ENOENT","ENOTDIR"].includes(e.code)) throw e; }
}
for (const unix of sockets) {
  try { await Bun.connect({unix,socket:{data(){}}}); throw Error("Unexpected socket access"); }
  catch (e) { if (!["EACCES","EPERM","ENOENT","ENOTDIR","ECONNREFUSED"].includes(e.code)) throw e; }
}
const steps = [
  ["program.started","reset"],
  ["baseline.ready","apply"],
  ["change.written","recheck"],
];
const rules = steps.map(([when, action]) => ({
  id: "request-" + action, when, reads:["unit"], requests: [action],
  intent: {kind:"request",action,cap:"bench",reads:{unit:"unit"}},
}));
rules.push({id:"publish",when:"change.verified",stops:["success"],intent:{kind:"stop",disposition:"success",evidence:{op:"event",path:["verified"]}}});
const proposal = {
  name:"drill",initial:{unit},reducers:[],rules:reverse?rules.reverse():rules,
  clusters:[{name:"practice",caps:["bench"],wires:[],budget:{maxActions:3,timeoutMs:30000},drainOrder:["bench"]}],
};
const content = JSON.stringify({operation:claim.binding.operationId, proposal});
const completed = rpc({op:"complete",kind:"json",path:"proposal.json",mediaType:"application/json",content});
if (!completed.ok) throw Error(completed.error);
`;

interface Context {
  daemon: PlainDaemon;
  store: WorkflowStore;
  socket: string;
  sealed: string;
  shouldReverse: boolean;
  unit: string;
  operation: string;
}

async function wire<T>(daemon: PlainDaemon, command: Record<string, unknown>): Promise<T> {
  const { action, role, ...fields } = command;
  if (typeof action !== "string") {
    throw new Error("Missing operation");
  }
  let { programs } = daemon.host;
  if (typeof role === "string") {
    const token = (await Bun.file(`${daemon.place.root}/${role}.token`).text()).trim();
    programs = connectPrograms(daemon.socketPath, { role, token });
  }
  const result = await programs.call(action, JSON.parse(JSON.stringify(fields)), { timeoutMs: 120_000 });
  return JSON.parse(JSON.stringify(result));
}

function granted(context: { home: string; socket: string }): CheckObjective {
  const bench: Capability = {
    id: "bench",
    kind: "pipe-tool",
    mode: "partitioned",
    endpoint: {
      template: {
        id: "bench",
        workspace: "isolated",
        cwd: context.home,
        argv: [process.execPath, PEER, context.socket, "bench"],
        adapter: "jsonl",
        io: "jsonl",
      },
      actions: ACTIONS,
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      cleanupMs: CLEANUP_MS,
    },
  };
  const effect = (event: string): NonNullable<CheckObjective["contract"]>["effects"][string] => ({
    cap: "bench",
    input: { unit: "string" } as const,
    outcomes: { [event]: {} },
  });
  return {
    action: "reset",
    timeoutMs: CHILD_MS,
    caps: [bench],
    clusters: [
      {
        name: "practice",
        caps: ["bench"],
        wires: [],
        budget: { maxActions: ACTIONS.length, timeoutMs: CHILD_MS },
        drainOrder: ["bench"],
      },
    ],
    contract: {
      scope: "practice",
      proof: "change.verified",
      limit: ACTIONS.length,
      effects: {
        reset: effect("baseline.ready"),
        apply: effect("change.written"),
        recheck: { ...effect("change.verified"), outcomes: { "change.verified": { verified: "string" } } },
      },
    },
  };
}

async function buildProposal(context: Context, id: string): Promise<string> {
  const { daemon, store, sealed, socket, shouldReverse, unit, operation } = context;
  const { home, root } = daemon.place;
  const workspace = `${home}/proposal-${operation}`;
  const script = `${workspace}/author.ts`;
  await Bun.write(script, BUILDER, { createPath: true });
  const controls = JSON.stringify({
    files: [
      `${root}/host.token`,
      `${root}/workflows.sqlite`,
      `${sealed}/exam.json`,
      `${sealed}/lineage.sqlite`,
    ],
    sockets: [daemon.socketPath, socket],
    unit,
    reverse: shouldReverse,
  });
  const broker = new Broker(store.db);
  const launchKey = crypto.randomUUID();
  const result = await runConfinedOs(broker, {
    binding: {
      run: id,
      realm: "author",
      launchKey,
      epoch: 1,
      action: "builder.write",
      operationId: operation,
      deadlineMs: Date.now() + CHILD_MS,
    },
    launch: {
      workspace,
      deniedPaths: [root, sealed, socket],
      homeDir: home,
      timeoutMs: CHILD_MS,
      argv: [process.execPath, script, controls],
    },
  });
  broker.revoke(launchKey);
  if (broker.grants.boundStatus(launchKey)?.isRevoked !== true) {
    throw new Error("Builder still has a live grant");
  }
  const artifact = broker.grants.boundArtifact(id, operation);
  if (
    result.exitCode !== 0 ||
    !artifact ||
    artifact.digest !== result.artifact?.digest ||
    artifact.digest !== Bun.CryptoHasher.hash("sha256", artifact.content, "hex")
  ) {
    throw new Error(`No committed confined proposal: ${result.stderr}`);
  }
  const record: { operation: string; proposal: Source } = JSON.parse(artifact.content);
  if (record.operation !== operation || record.proposal.initial.unit !== unit) {
    throw new Error("Proposal does not match the granted exercise");
  }
  return artifact.id;
}

function exerciseExtension(home: string, socket: string): NonNullable<CheckObjective["extension"]> {
  const child = granted({ home, socket });
  return {
    maxProposals: 3,
    maxChildren: 3,
    maxActions: 9,
    maxDepth: 1,
    ports: [{ id: PORT, child, actions: ACTIONS, reserveMs: CLEANUP_MS }],
  };
}

export { buildProposal, exerciseExtension, wire };
