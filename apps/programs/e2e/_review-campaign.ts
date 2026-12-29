import { type AuthorModule, buildProgram } from "@seatd/program/compiler";
import type { ProgramPlan } from "@seatd/program/reactions";
import type { Rule } from "@seatd/signals";
import { editorCheckpoint } from "./_review-policy.ts";

const PEER = Bun.fileURLToPath(new URL("./_review-campaign-peer.ts", import.meta.url));

async function gymModule(): Promise<AuthorModule> {
  const built = await Bun.build({
    entrypoints: [Bun.fileURLToPath(new URL("../../../packages/gym/src/gym.ts", import.meta.url))],
    external: [
      "@seatd/program/cluster",
      "@seatd/program/program",
      "@seatd/program/fragments",
      "@seatd/program/expr",
    ],
    minify: { identifiers: true },
    format: "esm",
    target: "browser",
  });
  const [output] = built.outputs;
  if (!output || built.outputs.length !== 1) {
    throw new Error("Expected a single Gym author module");
  }
  return { name: "@seatd/gym", source: await output.text(), abi: 1 };
}

function checks(issuer: string): readonly Rule[] {
  return [
    {
      on: "Report",
      issuer,
      suite: "routes@1",
      translate: { valid: "pass", broken: "fail" },
      label: "review@1",
      values: { pass: 1, fail: 0 },
      credit: { via: "operation.decision", role: "editor", policy: "isolated@1" },
    },
  ];
}

async function reviewPrograms(
  home: string,
): Promise<{ production: ProgramPlan; wrapped: ProgramPlan; parent: ProgramPlan }> {
  const launch = (role: string): string =>
    JSON.stringify({
      cmd: [process.execPath, PEER, role, home],
      io: "jsonl",
      cwd: home,
      workspace: "isolated",
    });
  const ordinary = `${home}/review.ts`;
  const campaign = `${home}/campaign.ts`;
  await Bun.write(
    ordinary,
    `
import { cap, choose, emit, on, port, program, stop } from "@seatd/program";

const Ready = port("Ready",{base:"string"});
const Edit = port("Edit");
export const Edited = port("Edited",{subject:"string",split:"string"});
export const writer = cap.program("writer", { ...${launch("writer")}, actions:{
  prepare:{input:{},outcomes:{Ready:Ready.schema}},
  update:{input:{base:"string",destination:"string"},outcomes:{Edited:Edited.schema}},
}});
export const policy = {rule:"author",role:"editor",checkpoint:${JSON.stringify(editorCheckpoint)},mode:"model",visible:[],limit:1};
export const author = [
  on({when:"program.started",requests:[writer.actions.prepare]},()=>writer.actions.prepare({})),
  on({id:"author",when:Ready,chooses:[Edit],requests:[writer.actions.update]},input=>
    choose(Edit,{context:[],options:{
      migrate:writer.actions.update({base:input.base,destination:"/settings"}),
      guard:writer.actions.update({base:input.base,destination:"/signin"}),
      redirect:writer.actions.update({base:input.base,destination:"/archive"}),
    }})),
];

export const Candidate = port<{subject:string}>("Candidate", {subject:"string"});
export const Finding = port<{subject:string,kind:string}>("Finding", {subject:"string",kind:"string"});
const Report = port("Report", {
  subject:"string",current:"string",tree:"string",suite:"string",complete:"boolean",passed:"boolean",
  split:"string",code:"string",applied:"string",proposed:"string",baselineClean:"boolean",
  unassisted:"boolean",completeContributors:"boolean",
});
export const actions = { inspect: { input: Candidate.schema, outcomes: { Report: Report.schema } } };
export const CI = cap.program("ci", { ...${launch("production")}, actions, signals:${JSON.stringify(checks("ci"))} });

export const review = [
  on({ when: Candidate, requests: [CI.actions.inspect] }, candidate => CI.actions.inspect(candidate)),
  on({ when: Report, emits: [Finding] }, receipt => emit(Finding, {
    subject: receipt.subject,
    kind: receipt.current === receipt.tree && receipt.suite === "routes@1" && receipt.complete
      ? (receipt.passed ? "green" : "red") : "unknown",
  })),
];

export default program({
  name: "review", caps: [writer,CI], policy,
  rules: [
    ...author,
    on({when:Edited,emits:[Candidate]},input=>emit(Candidate,{subject:input.subject})),
    ...review,
    on({ when: Finding, stops: ["reviewable", "not-ready"], successStops: ["reviewable"] }, finding =>
      finding.kind === "green" ? stop("reviewable", finding) : stop("not-ready", finding)),
  ],
});
`,
  );
  const production = await buildProgram(ordinary);
  await Bun.write(
    campaign,
    `
import { cap, emit, on, port, program, stop } from "@seatd/program";
import { exercise } from "@seatd/gym";
import { review, Candidate, Finding, CI, actions, author, writer, Edited, policy } from "./review.ts";

const fixture = cap.program("fixture", { ...${launch("fixture")}, actions, signals:${JSON.stringify(checks("fixture"))} });
const verified = port("Verified", { reward:"number", evidence:"string", end:"string", cleaned:"boolean" });
const missing = port("Missing", { reason:"string" });
const examiner = cap.program("examiner", {
  ...${launch("examiner")},
  actions: { grade: { input: Finding.schema, outcomes: { Verified: verified.schema, Missing: missing.schema } } },
});
const independentSuite = { examiner, verified, missing };
export const trial = exercise("review-trial", {
  participant: review, input: Candidate, result: Finding, replaces: CI, world: fixture, labels: independentSuite,
});

export default program({
  ...trial, name: "review-campaign", caps: [writer,...trial.caps], specs: trial.specs, policy,
  initial: trial.initial, timeoutMs:60000, limit:4,
  rules: [
    ...author,
    on({when:Edited,emits:[trial.open]},input=>emit(trial.open,{subject:input.subject})),
    ...trial.rules,
    on({ when: trial.graded, stops: ["graded"], successStops: ["graded"] }, result => stop("graded", result)),
    on({ when: trial.incomplete, stops: ["incomplete"] }, reason => stop("incomplete", reason)),
  ],
});
`,
  );
  const wrapped = await buildProgram(campaign, undefined, { modules: [await gymModule()] });
  const outer = `${home}/delivery.ts`;
  await Bun.write(
    outer,
    `
import { cap, emit, on, port, program, stop } from "@seatd/program";
import { author, writer, policy, Edited, Candidate, Finding, review, CI } from "./review.ts";

const Released = port("Released", {subject:"string"});
const Superseded = port("Superseded", {subject:"string",current:"string"});
const Queued = port("Queued", {subject:"string"});
const Publisher = cap.program("publisher", { ...${launch("publisher")}, actions: {
  promote: { input:Finding.schema, outcomes:{Released:Released.schema,Superseded:Superseded.schema} },
  queue: { input:Finding.schema, outcomes:{Queued:Queued.schema} },
}});
export default program({
  name:"delivery", caps:[writer,CI,Publisher], policy, limit:4,
  rules:[
    ...author,
    on({when:Edited,emits:[Candidate]},edit=>emit(Candidate,{subject:edit.subject})),
    ...review,
    on({when:Finding,requests:[Publisher.actions.promote,Publisher.actions.queue]},finding=>
      finding.kind==="green" ? Publisher.actions.promote(finding) : Publisher.actions.queue(finding)),
    on({when:Released,stops:["success"]},receipt=>stop("success",receipt)),
    on({when:Queued,stops:["success"]},receipt=>stop("success",receipt)),
    on({when:Superseded,stops:["failure"]},receipt=>stop("failure",receipt)),
  ],
});
`,
  );
  const parent = await buildProgram(outer);
  return { production, wrapped, parent };
}

export { gymModule, reviewPrograms };
