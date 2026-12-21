import {
  abort, activity, agent, all, branch, decision, end, flow, human, implementation, skip, workflow,
} from "@seatd/workflow";
import { brainstormer, researcher } from "./sessions.ts";

const measure = agent("measure", {
  session: researcher, result: { channel: "string" }, deadline: "6h", prompt: "Measure and report the receipt channel.",
});
const receipt = activity("receipt", {
  reads: [measure.output.channel], run: implementation("./checks.ts", "readReceipt"),
  result: { ok: "boolean" }, deadline: "10m", effect: "read",
});
const wrapup = agent("wrapup", {
  session: researcher, result: { questions: "array" }, deadline: "1h", prompt: "Close 005; list open questions.",
});
const brainstorm = agent("brainstorm", {
  session: brainstormer, result: { ideas: "array" }, deadline: "2h", prompt: "Brainstorm 006.",
});
const questions = decision("questions", {
  reads: [wrapup.output.questions], outcomes: ["none", "open"], run: implementation("./checks.ts", "hasOpen"),
});
const answer = human("answer", {
  role: "researcher-lead", reads: [wrapup.output.questions], result: { answers: "array" }, deadline: "24h",
});
const draft = agent("draft", {
  session: researcher, reads: [brainstorm.output.ideas, answer.output.or({ answers: [] })],
  deadline: "1h", prompt: "Draft 006 using the ideas and answers.",
});

const closeout = flow(
  measure,
  receipt,
  branch(receipt.output.ok, { yes: all(wrapup, brainstorm), no: abort("the measurement failed its receipt") }),
  questions,
  branch(questions.outcome.is("open"), { yes: answer, no: skip() }),
  draft,
  end(),
);

const measurement = { node: "measure", outcome: "accepted", output: { channel: "receipts/005.json" } };
const verified = { node: "receipt", outcome: "accepted", output: { ok: true } };
const ideas = { node: "brainstorm", outcome: "accepted", output: { ideas: ["test at full scale"] } };
const drafted = { node: "draft", outcome: "accepted", output: {} };
const effects = ["measure", "receipt", "wrapup", "brainstorm", "questions", "draft"];

export default workflow("closeout", closeout, {
  cases: [
    {
      name: "questions answered",
      facts: [
        measurement, verified, ideas,
        { node: "wrapup", outcome: "accepted", output: { questions: ["What scale?"] } },
        { node: "questions", outcome: "open", output: {} },
        { node: "answer", role: "researcher-lead", outcome: "accepted", output: { answers: ["full"] } },
        drafted,
      ],
      effects,
      terminal: "end",
    },
    {
      name: "no questions",
      facts: [
        measurement, verified,
        { node: "wrapup", outcome: "accepted", output: { questions: [] } },
        ideas, { node: "questions", outcome: "none", output: {} }, drafted,
      ],
      effects,
      terminal: "end",
    },
    {
      name: "receipt did not pass",
      facts: [measurement, { node: "receipt", outcome: "accepted", output: { ok: false } }],
      effects: ["measure", "receipt"],
      terminal: "abort",
    },
  ],
});
