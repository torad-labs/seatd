import { on, program, reduce, callerAction, spec, stop } from "@seatd/program";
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
const initial = { topic: "", draft: "", channel: "", hasFindings: false, approved: false };
const draft = callerAction("draft",study.draft.input);
const review = callerAction("astra.review",study["astra.review"].input);
const approval = callerAction("approval",study.approval.input);
const lock = callerAction("lock",study.lock.input);
const measure = callerAction("measure",study.measure.input);
const verify = callerAction("receipt",receipt.input);

export default program({
  name: "research",
  effects: { ...study, receipt },
  limit: 16,
  timeoutMs: 21_600_000,
  specs: [approvalAndReceipt],
  initial,
  reducers: [
    reduce("program.started", (_, event) => ({ topic: event.subject })),
    reduce("draft.done", (_, event) => ({ draft: event.text })),
    reduce("review.done", (_, event) => ({ hasFindings: event.hasBlockingFindings })),
    reduce("approval.done", (_, event) => ({ approved: event.approved })),
    reduce("measure.done", (_, event) => ({ channel: event.channel })),
  ],
  rules: [
    on<unknown,typeof initial>({id:"draft",when:"program.started",reads:["topic"],requests:[draft]},(_,ctx)=>draft({topic:ctx.state.topic})),
    on<unknown,typeof initial>({id:"review",when:"draft.done",reads:["draft"],requests:[review]},(_,ctx)=>review({draft:ctx.state.draft})),
    on<unknown,typeof initial>({id:"after-review",when:"review.done",reads:["hasFindings","topic","draft"],requests:[draft,approval]},
      (_,ctx)=>ctx.state.hasFindings?draft({topic:ctx.state.topic}):approval({draft:ctx.state.draft})),
    on<unknown,typeof initial>({id:"after-approval",when:"approval.done",reads:["approved","draft","topic"],requests:[lock,draft]},
      (_,ctx)=>ctx.state.approved?lock({draft:ctx.state.draft}):draft({topic:ctx.state.topic})),
    on<unknown,typeof initial>({id:"measure",when:"lock.done",reads:["draft"],requests:[measure]},(_,ctx)=>measure({draft:ctx.state.draft})),
    on<unknown,typeof initial>({id:"verify-receipt",when:"measure.done",reads:["channel"],requests:[verify]},(_,ctx)=>verify({channel:ctx.state.channel})),
    on({ when: checked, stops: ["success", "failure"] }, event =>
      event.ok ? stop("success") : stop("failure"),
    ),
  ],
});
