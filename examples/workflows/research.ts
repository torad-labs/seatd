import { on, program, reduce, stop, spec } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { receipt } from "./checks.ts";
import { study } from "./sessions.ts";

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
    on({ when: "receipt.checked", stops: ["success", "failure"] }, event =>
      event.ok ? stop("success") : stop("failure"),
    ),
  ],
});
