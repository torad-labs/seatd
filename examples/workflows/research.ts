import {
  abort, activity, agent, back, branch, decide, end, flow, human, implementation, loop, not, parallel, workflow,
} from "@seatd/workflow";
import type { WorkflowFact } from "@seatd/workflow/plan";
import { astra, carbon, researcher } from "./sessions.ts";

const draft = agent("draft", {
  session: researcher, prompt: "Draft the measurement plan.", result: { text: "string" }, attempts: 2, deadline: "30m",
});
function review(seat: typeof astra, input: typeof draft.output) {
  return agent(seat.name, {
    session: seat, reads: [input], prompt: "Review this plan for blocking findings.",
    result: { hasBlockingFindings: "boolean" }, deadline: "1h",
  });
}
const panel = parallel("review", [review(astra, draft.output), review(carbon, draft.output)], { deadline: "1h" });
const approval = human("approval", { role: "approver", protects: [draft.output, panel.output], deadline: "48h" });
const lock = agent("lock", {
  session: researcher, requires: [approval.receipt], reads: [draft.output],
  prompt: "Lock the approved plan.", deadline: "15m",
});
const measure = agent("measure", {
  session: researcher, requires: [approval.receipt], reads: [draft.output],
  prompt: "Measure the locked plan and report the receipt channel.",
  result: { channel: "string" }, deadline: "6h",
});
const receipt = activity("receipt", {
  reads: [measure.output.channel], run: implementation("./checks.ts", "readReceipt"),
  result: { ok: "boolean" }, deadline: "10m", effect: "read",
});

const study = flow(
  loop([draft, panel], {
    until: not(panel.output.hasBlockingFindings),
    max: 3,
    exhausted: decide({ id: "review-exhausted", deadline: "24h" }),
  }),
  approval,
  branch(approval.passed, { yes: lock, no: back(draft, { max: 2, exhausted: abort() }) }),
  measure,
  receipt,
  branch(receipt.output.ok, { yes: end(), no: decide({ id: "missing-receipt", deadline: "24h" }) }),
);

function round(text: string, hasBlockingFindings: boolean): WorkflowFact[] {
  return [
    { node: "draft", outcome: "accepted", output: { text } },
    { node: "astra", outcome: "accepted", output: { hasBlockingFindings } },
    { node: "carbon", outcome: "accepted", output: { hasBlockingFindings: false } },
  ];
}
const reviewEffects = ["draft", "astra", "carbon"];
const accepted: WorkflowFact[] = [
  { node: "approval", role: "approver", outcome: "approved", output: { approved: true } },
  { node: "lock", outcome: "accepted", output: {} },
  { node: "measure", outcome: "accepted", output: { channel: "receipts/005.json" } },
  { node: "receipt", outcome: "accepted", output: { ok: true } },
];
const finish = ["lock", "measure", "receipt"];

export default workflow("research", study, {
  cases: [
    {
      name: "approved first pass",
      facts: [...round("V1", false), ...accepted],
      effects: [...reviewEffects, ...finish],
      terminal: "end",
    },
    {
      name: "revise after a finding and a rejection",
      facts: [
        ...round("V1", true), ...round("V2", false),
        { node: "approval", role: "approver", outcome: "rejected", output: { approved: false } },
        ...round("V3", false), ...accepted,
      ],
      effects: [...reviewEffects, ...reviewEffects, ...reviewEffects, ...finish],
      terminal: "end",
    },
    {
      name: "bounded panel corrections",
      facts: [
        ...round("V1", true), ...round("V2", true), ...round("V3", true),
        { node: "review-exhausted", outcome: "abort", output: {} },
      ],
      effects: [...reviewEffects, ...reviewEffects, ...reviewEffects],
      terminal: "abort",
    },
  ],
});
