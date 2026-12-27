import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type {
  SignalRule,
  TapAckRequest,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "@seatd/signals/types";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram } from "@seatd/workflow/reactions";
import {
  bootTransportDaemon,
  type PlainDaemon,
  plainPlace,
  removePlace,
} from "../../feature-daemon/e2e/_plain-daemon.ts";
import type { TapProfile } from "../src/adapters/sqlite/tap-fields.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { client } from "../src/control/client.adapter.ts";
import type { History } from "../src/run/reactions.policy.ts";
import type { Menu, Receipt, Selection } from "../src/run/reactions.types.ts";
import { PEER } from "./_endpoint-peer.ts";
import { accepted, CYLINDER_SERIAL, LIMIT_MS } from "./_observer.ts";
import { type Impression, PRINTER } from "./_signals-printer.ts";

const LAUNCHER = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const CLEANUP_MS = 5000;
const ROLE = "clerk";
const CHECKPOINT = "layout-v1";
const FORBIDDEN_LAYER2 = /signal|reward|credit|allocat/iu;
const FIT = "annotation.fields.fits";
const PROFILE: TapProfile = {
  id: "inspection",
  revision: 1,
  reader: "analyst",
  retention: 64,
  fields: [
    "input.kind",
    "action",
    "operation",
    "receipt.version",
    "receipt.application",
    FIT,
    "annotation.fields.id",
    "annotation.fields.actor",
    "annotation.fields.role",
    "annotation.fields.checkpoint",
  ],
};
const OPTIONAL: TapProfile = {
  id: "proofs",
  revision: 1,
  reader: "analyst",
  retention: 64,
  fields: [
    "input.kind",
    "action",
    "operation.digest",
    "receipt.version",
    "receipt.application",
    "receipt.outcome",
  ],
};
const FIT_SIGNALS: readonly SignalRule[] = [
  {
    id: "fit",
    source: "annotation",
    kind: "scan",
    action: "publish",
    field: FIT,
    units: "labels",
    values: [
      { when: true, label: "complete", value: 1 },
      { when: false, label: "clipped", value: 0 },
    ],
    decision: { kind: "choice", role: ROLE, checkpoint: CHECKPOINT },
    required: true,
  },
];
const OPTIONAL_SIGNALS: readonly SignalRule[] = [
  {
    id: "draft",
    source: "receipt",
    action: "typeset",
    field: "receipt.outcome",
    units: "drafts",
    values: [{ when: "prepared", label: "prepared" }],
  },
];

function tapSource(daemon: PlainDaemon, reader: string): TapDeltaSource {
  return {
    async deltas(request: TapDeltaRequest): Promise<TapDeltaPage> {
      return await accepted<TapDeltaPage>(daemon, {
        action: "deltas",
        id: request.run,
        role: reader,
        subscriber: request.subscriber,
        revision: request.revision,
        after: request.after,
        limit: request.limit,
      });
    },
    async ack(request: TapAckRequest): Promise<{ readonly acknowledged: number }> {
      return await accepted<{ readonly acknowledged: number }>(daemon, {
        action: "ack",
        id: request.run,
        role: reader,
        subscriber: request.subscriber,
        revision: request.revision,
        through: request.through,
      });
    },
  };
}

function signalsDbPath(daemon: PlainDaemon): string {
  return `${daemon.place.home}/signals.sqlite`;
}

function layer2SchemaMatches(daemon: PlainDaemon): string[] {
  using store = new WorkflowStore(`${daemon.place.root}/workflows.sqlite`);
  const objects = store.db
    .query<{ name: string; sql: string | null }, []>(
      "SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'view', 'trigger')",
    )
    .all();
  return objects
    .filter(({ name, sql }) => FORBIDDEN_LAYER2.test(name) || FORBIDDEN_LAYER2.test(sql ?? ""))
    .map(({ name }) => name);
}
const policy = {
  rule: "layout",
  role: ROLE,
  checkpoint: CHECKPOINT,
  mode: "control",
  visible: ["wide"],
  limit: 1,
} as const;

const source = program({
  name: "labels",
  initial: { title: "", wide: false, compact: false },
  reducers: [
    reduce({ id: "title", when: "program.started" }, { title: "subject" }),
    reduce({ id: "size", when: "prepared" }, { wide: "wide" }),
  ],
  rules: [
    on({ id: "draft", when: "program.started" }, ({ request }) => request("typeset", { title: "title" })),
    on({ id: "layout", when: "prepared" }, ({ choose, request }) =>
      choose("wide", {
        yes: request("publish", { wide: "wide" }),
        no: request("publish", { wide: "compact" }),
      }),
    ),
    on({ id: "finish", when: "printed" }, ({ stop }) => stop("success")),
  ],
});

function ledger(daemon: PlainDaemon): string {
  return `${daemon.place.home}/impressions`;
}

async function setup(resources: AsyncDisposableStack): Promise<PlainDaemon> {
  const place = await plainPlace("private");
  resources.defer(() => removePlace(place));
  const daemon = await bootTransportDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
    [SEATD_VARIABLE.roles.current]: "analyst,clerk",
  });
  resources.defer(() => daemon.close());
  await client(["init", "--program-root", place.root]);
  await Bun.write(ledger(daemon), "");
  return daemon;
}

function begin(daemon: PlainDaemon, id: string): Promise<unknown> {
  const objective: CheckObjective = {
    action: "typeset",
    timeoutMs: LIMIT_MS,
    policy,
    contract: {
      scope: "press",
      proof: "printed",
      limit: 2,
      effects: {
        typeset: { input: { title: "string" }, outcomes: { prepared: { wide: "boolean" } } },
        publish: { input: { wide: "boolean" }, outcomes: { printed: {} } },
      },
    },
    endpoint: {
      template: {
        id: "printer",
        workspace: "shared",
        cwd: daemon.place.home,
        argv: [process.execPath, PRINTER, ledger(daemon)],
        adapter: JSON.stringify({ kind: "executable", argv: [process.execPath, PEER] }),
      },
      catalog: { adapter: "printer", revision: "1" },
      actions: ["publish", "typeset"],
      cleanupMs: CLEANUP_MS,
    },
  };
  const plan = compileProgram(source, objective);
  const start = { action: "run", id, plan, objective, subject: CYLINDER_SERIAL };
  return accepted(daemon, start);
}

async function impressions(daemon: PlainDaemon, id: string): Promise<Impression[]> {
  const log = await Bun.file(ledger(daemon)).text();
  return log
    .trim()
    .split("\n")
    .map((line): Impression => JSON.parse(line))
    .filter(({ receipt }) => receipt.request.run === id);
}

interface Publication {
  readonly menu: Menu;
  readonly result: unknown;
  readonly choices: unknown;
  readonly native: Impression[];
  readonly applied: Receipt[];
  readonly history: History;
  readonly print: Impression;
  readonly selection: Selection;
}

async function publish(daemon: PlainDaemon, id: string): Promise<Publication> {
  const menu = await accepted<Menu>(daemon, { action: "menu", id, role: ROLE });
  const { run, decision, revision, checkpoint } = menu;
  const selection: Selection = { run, decision, revision, checkpoint, option: "no" };
  await accepted(daemon, { action: "select", id, role: ROLE, selection });
  const result = await accepted(daemon, { action: "recover", id });
  const choices = await accepted(daemon, { action: "decisions", id });
  const native = await impressions(daemon, id);
  const [, print] = native;
  if (!print) {
    throw new Error("Missing printed label");
  }
  const { history } = await accepted<{ history: History }>(daemon, { action: "show", id });
  const applied = history.entries.flatMap(({ input }) => {
    if (input.kind === "receipt") {
      return [input.receipt];
    }
    return [];
  });
  return { history, print, selection, menu, result, choices, native, applied };
}

// Run, launch, time and native application identities differ between the two real executions.
function control({ entries }: History): unknown[] {
  return entries.map(({ input, cut }) => {
    const { phase, event, values, selected, actor, selection, request, disposition } = cut;
    const { operation, payload, action } = request ?? {};
    return {
      kind: input.kind,
      phase,
      event,
      values,
      selected,
      actor,
      option: selection?.option,
      operation,
      payload,
      action,
      disposition,
    };
  });
}

export type { Publication };
export {
  begin,
  CHECKPOINT,
  control,
  FIT_SIGNALS,
  impressions,
  layer2SchemaMatches,
  OPTIONAL,
  OPTIONAL_SIGNALS,
  PROFILE,
  publish,
  ROLE,
  setup,
  signalsDbPath,
  tapSource,
};
