import { on, program, reduce, callerAction, spec, stop } from "@seatd/program";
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

const initial = { study: "", channel: "", hasQuestions: false, ideas: "", answers: "" };
const measure = callerAction("measure",closeout.measure.input);
const verify = callerAction("receipt",receipt.input);
const wrapup = callerAction("wrapup",closeout.wrapup.input);
const brainstorm = callerAction("brainstorm",closeout.brainstorm.input);
const answer = callerAction("answer",closeout.answer.input);
const draft = callerAction("draft",closeout.draft.input);

export default program({
  name: "closeout",
  effects: { ...closeout, receipt },
  limit: 12,
  timeoutMs: 21_600_000,
  specs: [receiptGate],
  initial,
  reducers: [
    reduce("program.started", (_, event) => ({ study: event.subject })),
    reduce("measure.done", (_, event) => ({ channel: event.channel })),
    reduce("wrapup.done", (_, event) => ({ hasQuestions: event.hasQuestions })),
    reduce("brainstorm.done", (_, event) => ({ ideas: event.ideas })),
    reduce("answer.done", (_, event) => ({ answers: event.answers })),
  ],
  rules: [
    on<unknown,typeof initial>({id:"measure",when:"program.started",reads:["study"],requests:[measure]},(_,ctx)=>measure({study:ctx.state.study})),
    on<unknown,typeof initial>({id:"verify-receipt",when:"measure.done",reads:["channel"],requests:[verify]},(_,ctx)=>verify({channel:ctx.state.channel})),
    on<{ok:boolean},typeof initial>({id:"after-receipt",when:checked,reads:["study"],requests:[wrapup],stops:["failure"]},(event,ctx)=>event.ok?wrapup({study:ctx.state.study}):stop("failure")),
    on<unknown,typeof initial>({id:"after-wrapup",when:"wrapup.done",reads:["study"],requests:[brainstorm]},(_,ctx)=>brainstorm({study:ctx.state.study})),
    on<unknown,typeof initial>({id:"triage-questions",when:"brainstorm.done",reads:["hasQuestions","study","ideas","answers"],requests:[answer,draft]},
      (_,ctx)=>ctx.state.hasQuestions?answer({study:ctx.state.study}):draft({ideas:ctx.state.ideas,answers:ctx.state.answers})),
    on<unknown,typeof initial>({id:"after-answer",when:"answer.done",reads:["ideas","answers"],requests:[draft]},(_,ctx)=>draft({ideas:ctx.state.ideas,answers:ctx.state.answers})),
    on({ when: "draft.done", stops: ["success"] }, () => stop("success")),
  ],
});
