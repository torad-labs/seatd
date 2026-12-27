import type { SeatdClient } from "@seatd/client/seatd-client";
import { connectWorkflows } from "@seatd/client/workflow-client";
import { MemorySignalStore } from "@seatd/signals/memory";
import { SignalSubscriber } from "@seatd/signals/subscriber";
import type {
  AllocationPage,
  SignalStore,
  SignalSubscription,
  TapAckRequest,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "@seatd/signals/types";
import type { PlainDaemon } from "../../feature-daemon/e2e/_plain-daemon.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { Taps } from "../src/adapters/sqlite/taps.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { History } from "../src/run/reactions.policy.ts";
import type { Menu } from "../src/run/reactions.types.ts";

const OPTIONAL = /(?:@seatd|packages)\/(?:gym|signals)(?:\/|$)/u;
const PAGE = 64;
const address = { run: "repair", subscriber: "binding-workspace", revision: 1 };

interface Decision {
  id: string;
  operation: string;
  seq: number;
}

function decisions({ entries }: History): Decision[] {
  return entries.flatMap(({ seq, cut, input }) => {
    if (input.kind !== "select" || cut.phase !== "committed" || input.actor !== "editor" || !cut.request) {
      return [];
    }
    const { decision, revision } = input.selection;
    return [{ id: `${decision}:${revision}`, operation: cut.request.operation, seq }];
  });
}

async function chooseAsEditor(daemon: PlainDaemon, id: string, option: string): Promise<unknown> {
  const token = (await Bun.file(`${daemon.place.root}/editor.token`).text()).trim();
  const editor = connectWorkflows(daemon.socketPath, { token, role: "editor" });
  const menu: Omit<Menu, "role"> = JSON.parse(JSON.stringify(await editor.menu({ id })));
  if (menu.run !== id || !menu.options.includes(option) || menu.checkpoint !== "draft-v1") {
    throw new Error("Unexpected editor assignment");
  }
  const { run, decision, revision, checkpoint } = menu;
  await editor.select({ id, selection: { run, decision, revision, checkpoint, option } });
  return await daemon.host.programs.recover({ id }, { timeoutMs: 60_000 });
}

function readerFor(host: SeatdClient, store: SignalStore = new MemorySignalStore()): SignalSubscriber {
  const source: TapDeltaSource = {
    async deltas({ run: id, subscriber, revision, after, limit }: TapDeltaRequest): Promise<TapDeltaPage> {
      const page = await host.programs.call("deltas", { id, subscriber, revision, after, limit });
      return JSON.parse(JSON.stringify(page));
    },
    async ack({
      run: id,
      subscriber,
      revision,
      through,
    }: TapAckRequest): Promise<{ readonly acknowledged: number }> {
      const ack = await host.programs.ack({ id, subscriber, revision, through });
      return JSON.parse(JSON.stringify(ack));
    },
  };
  return new SignalSubscriber(source, store, { pageLimit: 2 });
}

type Plan = History["admission"]["plan"];
type Binding = NonNullable<Parameters<SignalSubscriber["follow"]>[1]["endpoint"]>;

function binding({ template, signals }: NonNullable<Plan["endpoint"]>): Binding {
  return { template, signals: (signals ?? []).map((rule) => ({ ...rule })) };
}

function follow(reader: SignalSubscriber, id: string, plan: Plan): Promise<readonly SignalSubscription[]> {
  const { endpoint, caps } = plan;
  return reader.follow(id, {
    ...(endpoint && { endpoint: binding(endpoint) }),
    caps: (caps ?? []).map((cap) => {
      if ("endpoint" in cap && cap.endpoint) {
        return { id: cap.id, endpoint: binding(cap.endpoint) };
      }
      return { id: cap.id };
    }),
  });
}

async function project(
  host: SeatdClient,
  history: History,
  store: SignalStore,
): Promise<{
  page: AllocationPage;
  repeated: AllocationPage;
  reader: SignalSubscriber;
  subscription: SignalSubscription;
}> {
  const { run: id } = address;
  const reader = readerFor(host, store);
  const [subscription] = await follow(reader, id, history.admission.plan);
  if (!subscription) {
    throw new Error("Missing binding subscription");
  }
  const page = reader.allocations({ ...address, after: 0, limit: PAGE });
  await reader.catchUp(address);
  const repeated = reader.allocations({ ...address, after: page.through, limit: PAGE });
  return { page, repeated, reader, subscription };
}

// Reuse the actual admission, clock, dispatch and application identities. Independent
// launches would have different IDs even with exactly the same business inputs.
function removeSignals(admission: History["admission"]): void {
  for (const caps of [admission.plan.caps, admission.plan.objective.caps, admission.objective.caps]) {
    for (const cap of caps ?? []) {
      if (cap.kind !== "daemon-stream" && cap.endpoint) {
        const { signals: _signals, ...endpoint } = cap.endpoint;
        Object.assign(cap, { endpoint });
      }
    }
  }
}

function reproduce(history: History, fault?: SignalSubscription): { failures: number; bytes: string } {
  using store = new WorkflowStore(":memory:");
  const journal = reactions(store);
  const { run: id, subscriber, revision } = address;
  const admission = structuredClone(history.admission);
  if (!fault) {
    removeSignals(admission);
  }
  journal.admit(admission, history.started);
  let taps: Taps | undefined;
  if (fault) {
    taps = new Taps(store);
    taps.activate(id);
    taps.submit({ id, action: "revoke", subscriber, revision }, "host");
  }
  let failures = 0;
  for (const { seq, input, at } of history.entries) {
    journal.commit(id, seq - 1, { input, at });
    if (taps && input.kind === "receipt") {
      try {
        taps.submit({ id, action: "deltas", subscriber, revision, after: 0, limit: PAGE }, "host");
      } catch (error) {
        if (!(error instanceof Error) || error.message !== "Observation unavailable") {
          throw error;
        }
        failures += 1;
      }
    }
  }
  return { failures, bytes: JSON.stringify(journal.history(id).entries) };
}

// Run the committed inputs against the executor without either optional package.
async function stripped(home: string, history: History): Promise<void> {
  const built = await Bun.build({
    entrypoints: [Bun.fileURLToPath(new URL("./_automatic-credit-replay.ts", import.meta.url))],
    target: "bun",
    format: "esm",
    plugins: [
      {
        name: "execution-only",
        setup(builder: Bun.PluginBuilder): void {
          builder.onResolve({ filter: OPTIONAL }, ({ path }) => {
            throw new Error(`Execution cannot depend on ${path}`);
          });
        },
      },
    ],
  });
  const [entry] = built.outputs;
  if (!entry || built.outputs.length !== 1) {
    throw new Error("Expected a self-contained replay module");
  }
  const file = `${home}/replay.mjs`;
  await Bun.write(file, entry, { createPath: true });
  const processRun = Bun.spawn([process.execPath, "--no-install", file], {
    cwd: home,
    env: {},
    stdin: Response.json(history),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, text, failure] = await Promise.all([
    processRun.exited,
    new Response(processRun.stdout).text(),
    new Response(processRun.stderr).text(),
  ]);
  if (status !== 0 || text !== JSON.stringify(history.entries.at(-1)?.cut)) {
    throw new Error(`Stripped replay diverged: ${failure}`);
  }
}

export { address, chooseAsEditor, decisions, follow, project, readerFor, reproduce, stripped };
