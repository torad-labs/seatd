import { on, program, reduce, stop, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { receipt } from "./checks.ts";
import { closeout } from "./sessions.ts";

const receiptGate = spec("receipt-gate", {
  observes: ["program.started", "receipt.checked"],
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
    on({ id: "measure", when: "program.started" }, ({ request }) =>
      request("measure", { study: "study" }),
    ),
    on({ id: "verify-receipt", when: "measure.done" }, ({ request }) =>
      request("receipt", { channel: "channel" }),
    ),
    on({ id: "after-receipt", when: "receipt.checked" }, ({ match, request, stop }) =>
      match([
        {
          guard: expr.eq(expr.event("ok"), expr.lit(true)),
          intent: request("wrapup", { study: "study" }),
        },
        { intent: stop("failure") },
      ]),
    ),
    on({ id: "after-wrapup", when: "wrapup.done" }, ({ request }) =>
      request("brainstorm", { study: "study" }),
    ),
    on({ id: "triage-questions", when: "brainstorm.done" }, ({ match, request }) =>
      match([
        {
          guard: expr.eq(expr.state("hasQuestions"), expr.lit(true)),
          intent: request("answer", { study: "study" }),
        },
        { intent: request("draft", { ideas: "ideas", answers: "answers" }) },
      ]),
    ),
    on({ id: "after-answer", when: "answer.done" }, ({ request }) =>
      request("draft", { ideas: "ideas", answers: "answers" }),
    ),
    on({ when: "draft.done", stops: ["success"] }, () => stop("success")),
  ],
});
