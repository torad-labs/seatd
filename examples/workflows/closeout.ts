import { on, program, reduce, spec } from "@seatd/workflow";
import { cluster } from "@seatd/workflow/cluster";
import { expr } from "@seatd/workflow/expr";
import { receiptChecker } from "./checks.ts";
import { brainstormer, researcher } from "./sessions.ts";

const desk = cluster("closeout-desk", {
  caps: [researcher, brainstormer, receiptChecker],
  wires: [
    { from: "researcher", to: "receipt-checker", port: "measure.done" },
    { from: "brainstormer", to: "researcher", port: "brainstorm.done" },
  ],
  budget: { maxActions: 12, timeoutMs: 21_600_000 },
});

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
  caps: desk.caps,
  clusters: [desk.spec],
  specs: [receiptGate],
  initial: { study: "", channel: "", hasQuestions: false, ideas: "", answers: "" },
  reducers: [
    reduce({ id: "load-study", when: "program.started" }, { study: "subject" }),
    reduce({ id: "save-channel", when: "measure.done" }, { channel: "channel" }),
    reduce({ id: "save-wrapup", when: "wrapup.done" }, { hasQuestions: "hasQuestions" }),
    reduce({ id: "save-ideas", when: "brainstorm.done" }, { ideas: "ideas" }),
    reduce({ id: "save-answers", when: "answer.done" }, { answers: "answers" }),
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
    on({ id: "finish", when: "draft.done" }, ({ stop }) => stop("success")),
  ],
});
