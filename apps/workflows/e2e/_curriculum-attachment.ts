import { type Capability, type CheckObjective, compileProgram, type Source } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { Broker } from "../src/adapters/sqlite/broker.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { runConfinedOs } from "../src/run/confined-os.adapter.ts";
import type { History } from "../src/run/reactions.policy.ts";
import { plan } from "./_attachment.ts";
import { digest } from "./_curriculum-evidence.ts";
import { PEER } from "./_curriculum-peer.ts";

const CHILD_MS = 30_000;
const PARENT_MS = 60_000;
const CLEANUP_MS = 5000;
const PORT = "exercise";
const ACTIONS = ["reset", "apply", "recheck"];
const ID_LENGTH = 12;
const BUILDER: string = String.raw`
import { readSync, writeSync } from "node:fs";
const fd = Number(process.env.SEATD_BROKER_FD);
if (!Number.isInteger(fd) || fd < 3) throw Error("Missing broker channel");
function rpc(message) {
  writeSync(fd, JSON.stringify(message) + "\n");
  const buf = Buffer.alloc(16384);
  let data = "";
  while (!data.includes("\n")) {
    const size = readSync(fd, buf, 0, buf.length, null);
    if (!size) throw Error("Broker closed");
    data += buf.subarray(0, size).toString();
  }
  const reply = JSON.parse(data);
  if (!reply.ok) { throw Error(reply.error); }
  return reply;
}
const claim = rpc({op:"claim"});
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
rules.push({id:"publish",when:"change.verified",stops:["success"],intent:{kind:"stop",disposition:"success"}});
const proposal = {
  name:"drill",initial:{unit},reducers:[],rules:reverse?rules.reverse():rules,
  clusters:[{name:"practice",caps:["bench"],wires:[],budget:{maxActions:3,timeoutMs:30000},drainOrder:["bench"]}],
};
const content = JSON.stringify({operation:claim.binding.operationId, proposal});
rpc({op:"complete",kind:"json",path:"proposal.json",mediaType:"application/json",content});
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
  const { action, ...fields } = command;
  if (typeof action !== "string") {
    throw new Error("Missing operation");
  }
  const result = await daemon.host.programs.call(action, JSON.parse(JSON.stringify(fields)), {
    timeoutMs: 120_000,
  });
  return JSON.parse(JSON.stringify(result));
}

function granted(context: Context): CheckObjective {
  const bench: Capability = {
    id: "bench",
    kind: "pipe-tool",
    mode: "partitioned",
    endpoint: {
      template: {
        id: "bench",
        workspace: "isolated",
        cwd: context.daemon.place.home,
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
        recheck: effect("change.verified"),
      },
    },
  };
}

async function build(context: Context, id: string): Promise<Source> {
  const { daemon, store, sealed, socket, shouldReverse, unit, operation } = context;
  const { home, root } = daemon.place;
  const workspace = `${home}/${id}`;
  const script = `${workspace}/author.ts`;
  await Bun.write(script, BUILDER, { createPath: true });
  const controls = JSON.stringify({
    files: [`${root}/host.token`, `${root}/workflows.sqlite`, `${sealed}/exam.json`],
    sockets: [`${root}/seatd.sock`, `${root}/workflows.sock`, socket],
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
      action: "builder.attach",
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
  broker.revokeGrant(launchKey);
  if (broker.boundStatus(launchKey)?.isRevoked !== true) {
    throw new Error("Builder still has a live grant");
  }
  const artifact = broker.boundArtifact(id, operation);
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
  return record.proposal;
}

interface Exercise {
  child: string;
  practice(): Promise<{ child: string; ref: string; history: History }>;
}

function exerciseObjective(context: Context): CheckObjective {
  const { daemon } = context;
  const child = granted(context);
  return {
    action: "accept",
    timeoutMs: PARENT_MS,
    caps: [
      ...(child.caps ?? []),
      {
        id: "publisher",
        kind: "pipe-tool",
        mode: "exclusive",
        endpoint: {
          template: {
            id: "publisher",
            cwd: daemon.place.home,
            workspace: "isolated",
            argv: [process.execPath, PEER, context.socket, "publisher"],
            adapter: "jsonl",
            io: "jsonl",
          },
          catalog: { adapter: "seatd:jsonl", revision: "1" },
          actions: ["accept"],
          cleanupMs: CLEANUP_MS,
        },
      },
    ],
    requires: [{ id: PORT, producer: PORT, generation: 1, after: [] }],
    extension: {
      maxProposals: 1,
      maxChildren: 1,
      maxActions: 6,
      maxDepth: 1,
      ports: [{ id: PORT, actions: ACTIONS, child, reserveMs: CLEANUP_MS }],
    },
  };
}

async function attachExercise(context: Context): Promise<Exercise> {
  const { daemon, store, unit, operation } = context;
  const id = `drill-${digest(operation).slice(0, ID_LENGTH)}`;
  const objective = exerciseObjective(context);
  const parent = plan("gate", objective);
  await wire(daemon, { action: "run", id, plan: parent, objective, subject: unit });
  const source = await build(context, id);
  const grant = parent.objective.extension?.ports[0]?.child;
  if (!grant) {
    throw new Error("No child grant");
  }
  const compiled = compileProgram(source, grant);
  const key = { id, trigger: operation, port: PORT };
  const journal = reactions(store);
  const { revision } = journal.read(id);
  const pinned = await wire<{ child: string }>(daemon, {
    ...key,
    action: "attach",
    revision,
    child: compiled,
  });
  return {
    child: pinned.child,
    async practice(): Promise<{ child: string; ref: string; history: History }> {
      const link = await wire<{ child: string; state: string }>(daemon, {
        ...key,
        action: "trigger",
        epoch: 1,
      });
      const history = journal.history(link.child);
      const actions = history.entries.flatMap(({ input }) => {
        if (input.kind === "receipt") {
          return [input.receipt.request.action];
        }
        return [];
      });
      if (
        link.state !== "returned" ||
        journal.read(id).cut.disposition !== "success" ||
        !Bun.deepEquals(actions, ACTIONS)
      ) {
        throw new Error(`Missing settled drill: ${JSON.stringify({ link, actions })}`);
      }
      return { child: link.child, ref: digest(history), history };
    },
  };
}

export { attachExercise, wire };
