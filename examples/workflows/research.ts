import { on, program, reduce, programAction, spec, stop } from "@seatd/program";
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
        "lock.done": () => ({to:"awaiting_receipt",state:{isApproved:true}}),
      },
    },
    awaiting_receipt: {
      kind: "hot",
      on: {
        "receipt.checked": reading => reading.ok === true ? "passed" : "failed",
      },
    },
    passed: { kind: "cold" },
    failed: { kind: "cold" },
  },
});

// The same action names can be answered by the host or bound by its launch objective.
const initial = { topic: "", draft: "", channel: "", hasFindings: false, approved: false };
const draft = programAction("draft",study.draft.input);
const review = programAction("astra.review",study["astra.review"].input);
const approval = programAction("approval",study.approval.input);
const lock = programAction("lock",study.lock.input);
const measure = programAction("measure",study.measure.input);
const verify = programAction("receipt",receipt.input);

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
