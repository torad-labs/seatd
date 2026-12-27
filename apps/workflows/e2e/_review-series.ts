import { buildProgram } from "@seatd/program/compiler";
import type { ProgramPlan } from "@seatd/program/reactions";
import type { Rule } from "@seatd/signals";
import { gymModule } from "./_review-campaign.ts";

const PEER = Bun.fileURLToPath(new URL("./_review-campaign-peer.ts", import.meta.url));
const credit = { via: "operation.decision", role: "editor", policy: "isolated@1" } as const;
const signals: readonly Rule[] = [
  {
    on: "Regression",
    issuer: "audit",
    suite: "guest@1",
    translate: { exposed: "regression", clear: "clean" },
    label: "regression@1",
    values: { regression: -1, clean: 0 },
    credit,
  },
  {
    on: "Combined",
    issuer: "audit",
    suite: "migration@1",
    translate: { guarded: "pass", broken: "fail" },
    label: "migration@1",
    values: { pass: 1, fail: 0 },
    credit: { ...credit, policy: "weighted@1", weights: { $subject: 3, $contributor: 1 } },
  },
];

// Import the exact exercise used for a single review. The host alone owns
// the revision chain and decides when to examine the previous revision.
async function reviewSeries(home: string): Promise<ProgramPlan> {
  const path = `${home}/series.ts`;
  const binding = {
    cmd: [process.execPath, PEER, "audit", home],
    io: "jsonl",
    cwd: home,
    workspace: "isolated",
    signals,
  };
  await Bun.write(
    path,
    `
import { cap, emit, on, port, program, reduce, stop } from "@seatd/program";
import { trial } from "./campaign.ts";
import { author, writer, Edited, policy } from "./review.ts";

const evidence = {
  subject:"string", suite:"string", code:"string", split:"string",
  applied:"string", proposed:"string", baselineClean:"boolean",
  completeContributors:"boolean", unassisted:"boolean",
};
const Regression = port("Regression", evidence);
const Combined = port("Combined", { ...evidence, contributor:"string" });
const audit = cap.program("audit", { ...${JSON.stringify(binding)}, actions:{
  regression:{input:{subject:"string"},outcomes:{Regression:Regression.schema}},
  combined:{input:{subject:"string",contributor:"string"},outcomes:{Combined:Combined.schema}},
}});
export default program({
  ...trial, name:"review-series", caps:[writer, ...trial.caps,audit], specs:trial.specs,
  initial:{...trial.initial, edits:0, previous:"", current:""}, timeoutMs:120000, limit:14,
  policy:{...policy,limit:3},
  rules:[
    ...author,
    reduce(Edited,(state,edit)=>({edits:state.edits+1,previous:state.current,current:edit.subject})),
    on({when:Edited,reads:["edits","previous"],requests:[audit.actions.regression],emits:[trial.open]},
      (edit,ctx)=>ctx.state.edits === 3
        ? audit.actions.regression({subject:ctx.state.previous})
        : emit(trial.open,{subject:edit.subject})),
    on({when:Regression,reads:["current"],requests:[audit.actions.combined]},
      (report,ctx)=>audit.actions.combined({subject:report.subject,contributor:ctx.state.current})),
    on({when:Combined,emits:[trial.open]},report=>emit(trial.open,{subject:report.contributor})),
    ...trial.rules,
    on({when:trial.graded,reads:["edits"],requests:[writer.actions.prepare],stops:["graded"],successStops:["graded"]},
      (grade,ctx)=>ctx.state.edits < 3 ? writer.actions.prepare({}) : stop("graded",grade)),
    on({when:trial.incomplete,stops:["incomplete"]},reason=>stop("incomplete",reason)),
  ],
});
`,
  );
  return await buildProgram(path, undefined, { modules: [await gymModule()] });
}

export { reviewSeries };
