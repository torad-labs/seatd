import {
  type CheckObjective,
  compileReactions,
  type Batch as Manifest,
  type ProgramPlan,
} from "@seatd/program/reactions";
import {
  bootTransportDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../daemon/e2e/_plain-daemon.ts";
import { readFrames } from "../src/adapters/host-files/program-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../src/composition/_interruptible-host.ts";
import { exchange } from "../src/control/_socket.ts";
import { client } from "../src/control/client.adapter.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { CHECKER, limit } from "./_batch-peer.ts";
import { PEER } from "./_endpoint-peer.ts";
import { ENV } from "./_native-binding-cli.ts";

const TIMEOUT_MS = 30_000;

interface Item {
  readonly id: string;
  readonly subject: string;
}
interface Result extends Item {
  readonly run: string;
  readonly state: string;
  readonly disposition?: string;
}
interface Batch {
  readonly id: string;
  readonly slots: readonly Result[];
}

type Mode = "loss" | "missing" | "conflict" | "interrupt" | "cancel";

function printerEndpoint(
  cwd: string,
  argv: readonly string[],
  actions: readonly string[],
): NonNullable<CheckObjective["endpoint"]> {
  return {
    template: {
      id: "printer",
      workspace: "shared",
      cwd,
      argv: [process.execPath, ...argv],
      adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER] }),
    },
    catalog: { adapter: "printer", revision: "1" },
    actions,
    cleanupMs: 5000,
  };
}

/** A program of one action, which the action's check ends. */
function plan(name: string, objective: CheckObjective): ProgramPlan {
  return compileReactions(
    name,
    [
      { id: "start", when: "program.started", intent: objective.action },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "reject", when: "check.failed", intent: "failure" },
      { id: "resolve", when: "check.unknown", intent: "uncertain" },
      { id: "timeout", when: "check.expired", intent: "expired" },
    ],
    { objective },
  );
}

interface Submission {
  readonly action: "batch";
  readonly plan: ProgramPlan;
  readonly objective: CheckObjective;
  readonly batch: Manifest;
}

function submission(home: string, mode: Mode, slots: readonly Item[]): Submission {
  const objective: CheckObjective = {
    action: "typeset",
    timeoutMs: TIMEOUT_MS,
    endpoint: printerEndpoint(home, [CHECKER, home, mode], ["typeset"]),
  };
  return {
    action: "batch",
    plan: plan("proofreader", objective),
    objective,
    batch: { version: 1, slots, capacity: Math.min(2, slots.length), maxActions: slots.length },
  };
}

async function fixture(
  resources: AsyncDisposableStack,
  settings: Readonly<Record<string, string>> = {},
): Promise<PlainDaemon> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const daemon = await bootTransportDaemon(place, { ...ENV, ...settings });
  resources.defer(() => daemon.close());
  await client(["init", "--program-root", place.root]);
  return daemon;
}

function failed(error: unknown): never {
  throw error;
}

function writer(root: string): Disposable {
  using resources = new DisposableStack();
  resources.use(programHost(resources.use(new WorkflowStore(`${root}/workflows.sqlite`)), root, { failed }));
  return resources.move();
}

function send(daemon: PlainDaemon, command: object): Promise<unknown> {
  const { token, place } = daemon;
  return exchange(`${place.root}/workflows.sock`, { id: "proofs", token, ...command });
}

type Answer = { ok: true; reply: Batch } | { ok: false; message: string };

function result(value: unknown): Batch {
  const answer: Answer = JSON.parse(JSON.stringify(value));
  if (!answer.ok) {
    throw new Error(answer.message);
  }
  if (answer.reply.id !== "proofs") {
    throw new Error(`Unexpected batch ID: ${answer.reply.id}`);
  }
  return answer.reply;
}

function completed(daemon: PlainDaemon): Promise<Batch> {
  return changed(daemon.place.root, limit(), async () => {
    const batch = result(await send(daemon, { action: "show" }));
    if (!batch.slots.some(({ state }) => ["active", "queued", "withdrawing"].includes(state))) {
      return batch;
    }
  });
}

// Wait for both sides of a contradiction to reach the actual pipe before the new writer looks.
async function recorded(directory: string): Promise<void> {
  await changed(`${directory}/journal.ndjson`, limit(), async () => {
    const frames = await readFrames(directory, 0);
    const facts = frames.filter(({ frame }) => frame.kind === "fact" && frame.fact === "application");
    if (facts.length === 2) {
      return true;
    }
  });
}

export type { Batch, Item };
export {
  completed,
  failed,
  fixture,
  plan,
  printerEndpoint,
  recorded,
  result,
  send,
  submission,
  TIMEOUT_MS,
  writer,
};
