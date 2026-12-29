import { cap } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { on, program, reduce } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { Endpoints } from "./adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "./adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "./adapters/sqlite/workflows.sqlite.ts";
import { binding, run, terminal } from "./run/_claim-fixture.ts";

const receiptRevision = 3;
const timeoutMs = 60_000;
const episode = "seat_17";
const name: string = binding.child;
function approvalPlan(cwd: string): ProgramPlan {
  const term = cap.endpoint("term", { kind: "terminal", mode: "partitioned", endpoint: terminal(cwd) });
  const source = program({
    name: "approval",
    caps: [term],
    initial: { note: "" },
    reducers: [reduce({ id: "decision", when: "approved" }, { note: "note" })],
    rules: [
      on({ id: "open", when: "program.started" }, ({ request }) => request("term.readScreen", {})),
      on({ id: "wait", when: "terminal.ok" }, ({ awakeable, stop }) =>
        awakeable("approved", { deadlineMs: timeoutMs, onExpire: stop("failure") }),
      ),
      on({ id: "finish", when: "approved" }, ({ match, awakeable, stop }) =>
        match([
          {
            guard: expr.eq(expr.state("note"), expr.lit("again")),
            intent: awakeable("approved", { deadlineMs: timeoutMs, onExpire: stop("failure") }),
          },
          { intent: stop("success") },
        ]),
      ),
    ],
  });
  return compileProgram(source, {
    action: "term.readScreen",
    caps: [term],
    timeoutMs,
    contract: {
      scope: "approval",
      limit: 2,
      proof: "approved",
      awakeables: { approved: { note: "string" } },
      effects: { "term.readScreen": { input: {}, outcomes: { "terminal.ok": {} } } },
    },
  });
}

function waiting(store: WorkflowStore, cwd: string): void {
  const plan = approvalPlan(cwd);
  const journal = new ReactionStore(store);
  const at = Date.now();
  const admission = {
    run,
    principal: "host",
    launchKey: binding.launch,
    binding,
    input: "",
    version: 1 as const,
    plan,
    objective: plan.objective,
  };
  journal.admit(admission, at);
  journal.commit(run, 0, { at, input: { kind: "reduce" } });
  const request = journal.commit(run, 1, { at, input: { kind: "dispatch", binding } })?.request;
  if (!request) {
    throw new Error("Missing terminal request");
  }
  journal.commit(run, 2, {
    at,
    input: {
      kind: "receipt",
      receipt: { request, application: "terminal", outcome: "terminal.ok", fields: {} },
    },
  });
  journal.commit(run, receiptRevision, { at, input: { kind: "reduce" } });
  new Endpoints(store).save({
    run,
    key: binding.launch,
    plan,
    started: at,
    subject: "private",
    capLives: { term: { kind: "terminal", binding, seat: name, episode, cwd } },
  });
}

export { episode, waiting };
