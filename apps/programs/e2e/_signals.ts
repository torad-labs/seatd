import { on, program, reduce } from "@seatd/program/program";
import { type CheckObjective, compileProgram } from "@seatd/program/reactions";
import type {
  SignalRule,
  TapAckRequest,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
} from "@seatd/signals/types";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import type { TapProfile } from "../src/adapters/sqlite/tap-fields.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import type { History } from "../src/run/reactions.policy.ts";
import type { Menu, Receipt, Selection } from "../src/run/reactions.types.ts";
import { printerEndpoint } from "./_batch.ts";
import { accepted, CYLINDER_SERIAL, fixture, LIMIT_MS } from "./_observer.ts";
import { receiptsOf } from "./_program-session.ts";
import { type Impression, PRINTER } from "./_signals-printer.ts";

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
  const daemon = await fixture(resources);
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
    endpoint: printerEndpoint(daemon.place.home, [PRINTER, ledger(daemon)], ["publish", "typeset"]),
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
  return { history, print, selection, menu, result, choices, native, applied: receiptsOf(history) };
}

// Run, launch, time and native application identities differ between the two real executions.
function control({ entries }: History): unknown[] {
  return entries.map(({ input, cut }) => {
    const { phase, event, values, selected, actor, selection, remaining, request, disposition } = cut;
    const { operation, payload, action, fingerprint } = request ?? {};
    return {
      kind: input.kind,
      phase,
      event,
      values,
      selected,
      actor,
      option: selection?.option,
      remaining,
      operation,
      payload,
      action,
      fingerprint,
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
