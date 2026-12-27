import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  type CheckObjective,
  compileReactions,
  type Batch as Manifest,
  type ReactionPlan,
} from "@seatd/workflow/reactions";
import {
  bootTransportDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import { readFrames } from "../src/adapters/host-files/workflow-files.adapter.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { programHost } from "../src/composition/_interruptible-host.ts";
import { client } from "../src/control/client.adapter.ts";
import { exchangeDedicated as exchange } from "../src/control/socket.adapter.ts";
import { changed } from "../src/run/endpoint-wait.adapter.ts";
import { CHECKER, limit } from "./_batch-peer.ts";
import { PEER } from "./_endpoint-peer.ts";

const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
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

function template(cwd: string, mode: Mode): CheckObjective {
  return {
    action: "typeset",
    timeoutMs: TIMEOUT_MS,
    endpoint: {
      template: {
        id: "printer",
        workspace: "shared",
        cwd,
        argv: [process.execPath, CHECKER, cwd, mode],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER] }),
      },
      catalog: { adapter: "printer", revision: "1" },
      actions: ["typeset"],
      cleanupMs: 5000,
    },
  };
}

interface Submission {
  readonly action: "batch";
  readonly plan: ReactionPlan;
  readonly objective: CheckObjective;
  readonly batch: Manifest;
}

function submission(home: string, mode: Mode, slots: readonly Item[]): Submission {
  const objective = template(home, mode);
  const plan = compileReactions(
    "proofreader",
    [
      { id: "print", when: "program.started", intent: "typeset" },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "reject", when: "check.failed", intent: "failure" },
      { id: "resolve", when: "check.unknown", intent: "uncertain" },
      { id: "timeout", when: "check.expired", intent: "expired" },
    ],
    { objective },
  );
  return {
    action: "batch",
    plan,
    objective,
    batch: { version: 1, slots, capacity: Math.min(2, slots.length), maxActions: slots.length },
  };
}

async function fixture(resources: AsyncDisposableStack): Promise<PlainDaemon> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const daemon = await bootTransportDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
  });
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
export { completed, fixture, recorded, result, send, submission, TIMEOUT_MS, writer };
