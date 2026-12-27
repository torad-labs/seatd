import { on, program, reduce, type RequestIntent, spec, stop } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { checked, receipt } from "./checks.ts";
import { closeout } from "./sessions.ts";

const receiptGate = spec("receipt-gate", {
  observes: ["program.started", checked],
  state: { isVerified: false },
  initial: "idle",
  successStates: ["passed"],
  isSealed: true,
  states: {
    idle: { kind: "cold", on: { "program.started": "checking" } },
    checking: {
      kind: "hot",
      on: {
        "receipt.checked": [
          {
            to: "passed",
            guard: expr.eq(expr.event("ok"), expr.lit(true)),
            patch: { isVerified: expr.lit(true) },
          },
          { to: "failed" },
        ],
      },
    },
    passed: { kind: "cold" },
    failed: { kind: "cold" },
  },
});

const draft: RequestIntent = {
  kind: "request",
  action: "draft",
  reads: { ideas: "ideas", answers: "answers" },
};

export default program({
  name: "closeout",
  effects: { ...closeout, receipt },
  limit: 12,
  timeoutMs: 21_600_000,
  specs: [receiptGate],
  initial: { study: "", channel: "", hasQuestions: false, ideas: "", answers: "" },
  reducers: [
    reduce("program.started", (_, event) => ({ study: event.subject })),
    reduce("measure.done", (_, event) => ({ channel: event.channel })),
    reduce("wrapup.done", (_, event) => ({ hasQuestions: event.hasQuestions })),
    reduce("brainstorm.done", (_, event) => ({ ideas: event.ideas })),
    reduce("answer.done", (_, event) => ({ answers: event.answers })),
  ],
  rules: [
    {
      id: "measure",
      when: "program.started",
      reads: ["study"],
      requests: ["measure"],
      intent: { kind: "request", action: "measure", reads: { study: "study" } },
    },
    {
      id: "verify-receipt",
      when: "measure.done",
      reads: ["channel"],
      requests: ["receipt"],
      intent: { kind: "request", action: "receipt", reads: { channel: "channel" } },
    },
    {
      id: "after-receipt",
      when: checked.name,
      reads: ["study"],
      requests: ["wrapup"],
      stops: ["failure"],
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.eq(expr.event("ok"), expr.lit(true)),
            intent: { kind: "request", action: "wrapup", reads: { study: "study" } },
          },
          { intent: { kind: "stop", disposition: "failure" } },
        ],
      },
    },
    {
      id: "after-wrapup",
      when: "wrapup.done",
      reads: ["study"],
      requests: ["brainstorm"],
      intent: { kind: "request", action: "brainstorm", reads: { study: "study" } },
    },
    {
      id: "triage-questions",
      when: "brainstorm.done",
      reads: ["hasQuestions", "study", "ideas", "answers"],
      requests: ["answer", "draft"],
      intent: {
        kind: "match",
        branches: [
          {
            guard: expr.eq(expr.state("hasQuestions"), expr.lit(true)),
            intent: { kind: "request", action: "answer", reads: { study: "study" } },
          },
          { intent: draft },
        ],
      },
    },
    {
      id: "after-answer",
      when: "answer.done",
      reads: ["ideas", "answers"],
      requests: ["draft"],
      intent: draft,
    },
    on({ when: "draft.done", stops: ["success"] }, () => stop("success")),
  ],
});
