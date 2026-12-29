import { expect, test } from "bun:test";
import { expr } from "@seatd/program/expr";
import { on, program, reduce } from "@seatd/program/program";
import { compileProgram, type Fields } from "@seatd/program/reactions";
import { bindSignals } from "@seatd/signals";
import { SqliteSignalStore } from "@seatd/signals/sqlite";
import type { TapDeltaPage } from "@seatd/signals/types";
import type { Binding, Cut, Input } from "../../run/reactions.types.ts";
import { storeDirectory } from "./_tap.ts";
import { ReactionStore } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const run = "countercheck";
const binding: Binding = { launch: run, realm: { run, id: run, revision: 1 }, child: run, generation: 1 };
const signal = {
  issuer: "reviewer",
  on: "checked",
  label: "quality",
  suite: "review",
  translate: { good: "pass", equal: "pass", bad: "fail" },
  values: { pass: 1, fail: 0 },
  credit: { via: "operation.decision", policy: "isolated@1", role: "author" },
} as const;
const subscription = bindSignals({
  run,
  subscriber: "binding-reviewer",
  revision: 1,
  retention: 64,
  signals: [signal],
});
const subject = { subject: "string", split: "string" } as const;
const verdict = {
  ...subject,
  code: "string",
  suite: "string",
  applied: "string",
  proposed: "string",
  unassisted: "boolean",
  completeContributors: "boolean",
  baselineClean: "boolean",
} as const;
const source = program({
  name: run,
  mode: "attended",
  initial: { subject: "edition", write: false },
  reducers: [reduce({ id: "pin", when: "ready" }, { write: "write" })],
  rules: [
    on({ id: "start", when: "program.started" }, ({ request }) => request("prepare", {})),
    on({ id: "decide", when: "ready" }, ({ choose, request }) =>
      choose("write", { yes: request("edit", {}), no: request("inspect", { subject: "subject" }) }),
    ),
    on({ id: "check", when: "edited" }, ({ request }) => request("inspect", { subject: "subject" })),
    on({ id: "changed", when: "modified" }, ({ request }) => request("inspect", { subject: "subject" })),
    on({ id: "finish", when: "checked" }, ({ request, stop, match }) =>
      match([
        { guard: expr.eq(expr.event("code"), expr.lit("good")), intent: request("prepare", {}) },
        {
          guard: expr.eq(expr.event("code"), expr.lit("equal")),
          intent: request("inspect", { subject: "subject" }),
        },
        { intent: stop("success") },
      ]),
    ),
  ],
});

function begin(store: WorkflowStore): (input: Input) => Cut {
  const plan = compileProgram(source, {
    action: "prepare",
    mode: "attended",
    timeoutMs: 100,
    contract: {
      scope: run,
      limit: 6,
      proof: "checked",
      effects: {
        prepare: { input: {}, outcomes: { ready: { write: "boolean" } } },
        edit: { input: {}, outcomes: { edited: subject } },
        inspect: { input: { subject: "string" }, outcomes: { checked: verdict, modified: subject } },
      },
    },
    endpoint: {
      template: { id: "reviewer", argv: ["reviewer"], cwd: "/tmp", workspace: "shared", adapter: "test" },
      actions: ["prepare", "edit", "inspect"],
      catalog: { adapter: "test", revision: "1" },
      cleanupMs: 1,
      signals: [signal],
    },
    policy: {
      rule: "decide",
      role: "author",
      visible: [],
      checkpoint: "initial",
      mode: "model",
      limit: 2,
      overrides: [{ fromChoice: 2, mode: "model", checkpoint: "withheld", learning: false }],
    },
  });
  const journal = new ReactionStore(store);
  journal.admit(
    {
      principal: "host",
      launchKey: run,
      binding,
      input: "text",
      version: 1,
      plan,
      objective: plan.objective,
    },
    0,
  );
  return (input: Input) => {
    const { revision } = journal.read(run);
    const cut = journal.commit(run, revision, { input, at: revision + 1 });
    if (!cut) {
      throw new Error("Commit lost");
    }
    return cut;
  };
}

type Step = (input: Input) => Cut;

function accept(step: Step, outcome: string, fields: Fields): void {
  const { request } = step({ kind: "dispatch", binding });
  if (!request) {
    throw new Error("No request to answer");
  }
  step({ kind: "receipt", receipt: { request, application: request.operation, outcome, fields } });
}

function decide(step: Step, option: string): void {
  step({ kind: "reduce" });
  accept(step, "ready", { write: option === "yes" });
  const { choice } = step({ kind: "reduce" });
  if (!choice) {
    throw new Error("Missing decision");
  }
  const { decision, revision, checkpoint } = choice;
  step({
    kind: "select",
    actor: "author",
    servedCheckpoint: checkpoint,
    selection: { run, decision, revision, checkpoint, option },
  });
}

const approved = {
  subject: "edition",
  split: "train",
  suite: "review",
  code: "good",
  proposed: "edit",
  applied: "edit",
  unassisted: true,
  baselineClean: true,
  completeContributors: true,
};

function cancelBeforeReceipt(step: Step, fields: Fields): { closed: Cut; late: Cut } {
  const { request } = step({ kind: "dispatch", binding });
  if (!request) {
    throw new Error("Missing dispatch");
  }
  const closed = step({ kind: "invalidate", reason: "cancelled", version: 1 });
  const receipt = { request, application: request.operation, outcome: "checked", fields };
  return { closed, late: step({ kind: "receipt", receipt }) };
}

function ingest(taps: Taps, store: SqliteSignalStore): TapDeltaPage {
  const after = store.cursor(subscription);
  const reply = taps.submit(
    { id: run, subscriber: subscription.subscriber, revision: 1, action: "deltas", after, limit: 64 },
    "host",
  );
  const page: TapDeltaPage = JSON.parse(JSON.stringify(reply));
  store.ingestPage(subscription, page);
  return page;
}

function firstPage(taps: Taps, path: string): ReturnType<SqliteSignalStore["page"]> {
  using store = new SqliteSignalStore(path);
  store.register(subscription);
  ingest(taps, store);
  return store.page({ ...subscription, after: 0, limit: 64 });
}

for (const mode of ["denied", "late", "later", "exam", "modified"] as const) {
  test(`a ${mode} recheck from the journal through the reopened credit ledger`, () => {
    using dir = storeDirectory();
    const path = `${dir.path}/signals.sqlite`;
    using workflow = new WorkflowStore(`${dir.path}/program.sqlite`);
    const step = begin(workflow);
    const taps = new Taps(workflow);
    taps.activate(run);
    decide(step, "yes");
    accept(step, "edited", { subject: "edition", split: "train" });
    step({ kind: "reduce" });
    accept(step, "checked", approved);
    const initial = firstPage(taps, path);
    expect(initial.changes).toMatchObject([
      { kind: "label", label: "pass" },
      { kind: "allocation", sign: 1 },
    ]);
    decide(step, "no");
    const contrary = { ...approved, code: "bad" };
    let cancellation: ReturnType<typeof cancelBeforeReceipt> | undefined;
    if (mode === "late") {
      accept(step, "checked", { ...approved, code: "equal" });
      step({ kind: "reduce" });
      cancellation = cancelBeforeReceipt(step, contrary);
    } else if (mode === "later") {
      accept(step, "checked", { ...approved, code: "equal" });
      step({ kind: "reduce" });
      accept(step, "checked", contrary);
    } else if (mode === "modified") {
      accept(step, "modified", { subject: "edition", split: "train" });
      step({ kind: "reduce" });
      accept(step, "checked", contrary);
    } else if (mode === "exam") {
      accept(step, "checked", { ...contrary, split: "exam" });
    } else {
      accept(step, "checked", contrary);
    }
    using reopened = new SqliteSignalStore(path);
    const page = ingest(taps, reopened);
    reopened.ingestPage(subscription, page);
    const { changes } = reopened.page({ ...subscription, after: initial.through, limit: 64 });
    expect(JSON.stringify(page)).not.toContain("withheld");
    expect(cancellation?.late).toEqual(cancellation?.closed);
    const withdrawals = changes.filter(({ sign }) => sign < 0);
    let expected: { kind: string }[] = [{ kind: "allocation" }, { kind: "label" }];
    let dispute = true;
    if (mode === "exam" || mode === "modified") {
      expected = [];
      dispute = false;
    }
    expect(withdrawals).toMatchObject(expected);
    expect(withdrawals).toHaveLength(expected.length);
    expect(changes.some((change) => change.kind === "exclusion" && change.reason === "disputed")).toBe(
      dispute,
    );
    expect(mode === "exam" && JSON.stringify(page).includes("bad")).toBe(false);
    expect(JSON.stringify(page).includes("affectedLabels")).toBe(dispute);
  });
}
