import { on, program, reduce, spec } from "@seatd/workflow";
import { cluster } from "@seatd/workflow/cluster";
import { expr } from "@seatd/workflow/expr";
import { receiptChecker } from "./checks.ts";
import { astra, carbon, researcher } from "./sessions.ts";

const studyCluster = cluster("research-study", {
  caps: [researcher, astra, carbon, receiptChecker],
  wires: [
    { from: "researcher", to: "astra", port: "draft.done" },
    { from: "researcher", to: "carbon", port: "draft.done" },
    { from: "researcher", to: "receipt-checker", port: "measure.done" },
  ],
  budget: { maxActions: 16, timeoutMs: 21_600_000 },
});

const approvalAndReceipt = spec("approval-and-receipt", {
  observes: ["program.started", "lock.done", "receipt.checked"],
  state: { isApproved: false },
  initial: "idle",
  successStates: ["passed"],
  isSealed: true,
  states: {
    idle: { kind: "cold", on: { "program.started": "awaiting_approval" } },
    awaiting_approval: {
      kind: "hot",
      on: {
        "lock.done": {
          to: "awaiting_receipt",
          patch: { isApproved: expr.lit(true) },
        },
      },
    },
    awaiting_receipt: {
      kind: "hot",
      on: {
        "receipt.checked": [
          { to: "passed", guard: expr.eq(expr.event("ok"), expr.lit(true)) },
          { to: "failed" },
        ],
      },
    },
    passed: { kind: "cold" },
    failed: { kind: "cold" },
  },
});

export default program({
  name: "research",
  caps: studyCluster.caps,
  clusters: [studyCluster.spec],
  specs: [approvalAndReceipt],
  initial: { topic: "", draft: "", channel: "", hasFindings: false, approved: false },
  reducers: [
    reduce({ id: "load-topic", when: "program.started" }, { topic: "subject" }),
    reduce({ id: "save-draft", when: "draft.done" }, { draft: "text" }),
    reduce({ id: "save-review", when: "review.done" }, { hasFindings: "hasBlockingFindings" }),
    reduce({ id: "save-approval", when: "approval.done" }, { approved: "approved" }),
    reduce({ id: "save-channel", when: "measure.done" }, { channel: "channel" }),
  ],
  rules: [
    on({ id: "draft", when: "program.started" }, ({ request }) =>
      request("draft", { topic: "topic" }),
    ),
    on({ id: "review", when: "draft.done" }, ({ request }) =>
      request("astra.review", { draft: "draft" }),
    ),
    on({ id: "after-review", when: "review.done" }, ({ choose, request }) =>
      choose("hasFindings", {
        yes: request("draft", { topic: "topic" }),
        no: request("approval", { draft: "draft" }),
      }),
    ),
    on({ id: "after-approval", when: "approval.done" }, ({ choose, request }) =>
      choose("approved", {
        yes: request("lock", { draft: "draft" }),
        no: request("draft", { topic: "topic" }),
      }),
    ),
    on({ id: "measure", when: "lock.done" }, ({ request }) =>
      request("measure", { draft: "draft" }),
    ),
    on({ id: "verify-receipt", when: "measure.done" }, ({ request }) =>
      request("receipt", { channel: "channel" }),
    ),
    on({ id: "finish", when: "receipt.checked" }, ({ match, stop }) =>
      match([
        { guard: expr.eq(expr.event("ok"), expr.lit(true)), intent: stop("success") },
        { intent: stop("failure") },
      ]),
    ),
  ],
});
