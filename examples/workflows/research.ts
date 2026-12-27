import { on, program, reduce, type RequestIntent, spec, stop } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { checked, receipt } from "./checks.ts";
import { study } from "./sessions.ts";

const approvalAndReceipt = spec("approval-and-receipt", {
  observes: ["program.started", "lock.done", checked],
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

// These are caller-owned effects, not operations on a managed endpoint.
const draft: RequestIntent = { kind: "request", action: "draft", reads: { topic: "topic" } };

export default program({
  name: "research",
  effects: { ...study, receipt },
  limit: 16,
  timeoutMs: 21_600_000,
  specs: [approvalAndReceipt],
  initial: { topic: "", draft: "", channel: "", hasFindings: false, approved: false },
  reducers: [
    reduce("program.started", (_, event) => ({ topic: event.subject })),
    reduce("draft.done", (_, event) => ({ draft: event.text })),
    reduce("review.done", (_, event) => ({ hasFindings: event.hasBlockingFindings })),
    reduce("approval.done", (_, event) => ({ approved: event.approved })),
    reduce("measure.done", (_, event) => ({ channel: event.channel })),
  ],
  rules: [
    {
      id: "draft",
      when: "program.started",
      reads: ["topic"],
      requests: ["draft"],
      intent: draft,
    },
    {
      id: "review",
      when: "draft.done",
      reads: ["draft"],
      requests: ["astra.review"],
      intent: { kind: "request", action: "astra.review", reads: { draft: "draft" } },
    },
    {
      id: "after-review",
      when: "review.done",
      reads: ["hasFindings", "topic", "draft"],
      requests: ["draft", "approval"],
      intent: {
        kind: "choose",
        field: "hasFindings",
        yes: draft,
        no: { kind: "request", action: "approval", reads: { draft: "draft" } },
      },
    },
    {
      id: "after-approval",
      when: "approval.done",
      reads: ["approved", "draft", "topic"],
      requests: ["lock", "draft"],
      intent: {
        kind: "choose",
        field: "approved",
        yes: { kind: "request", action: "lock", reads: { draft: "draft" } },
        no: draft,
      },
    },
    {
      id: "measure",
      when: "lock.done",
      reads: ["draft"],
      requests: ["measure"],
      intent: { kind: "request", action: "measure", reads: { draft: "draft" } },
    },
    {
      id: "verify-receipt",
      when: "measure.done",
      reads: ["channel"],
      requests: ["receipt"],
      intent: { kind: "request", action: "receipt", reads: { channel: "channel" } },
    },
    on({ when: checked, stops: ["success", "failure"] }, event =>
      event.ok ? stop("success") : stop("failure"),
    ),
  ],
});
