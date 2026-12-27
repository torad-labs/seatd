import { type AuthorModule, buildProgram } from "@seatd/program/compiler";

import type { ProgramPlan } from "@seatd/program/reactions";

const PEER = Bun.fileURLToPath(new URL("./_review-campaign-peer.ts", import.meta.url));

async function gymModule(): Promise<AuthorModule> {
  const built = await Bun.build({
    entrypoints: [Bun.fileURLToPath(new URL("../../../packages/gym/src/gym.ts", import.meta.url))],
    external: ["@seatd/program/program", "@seatd/program/fragments", "@seatd/program/expr"],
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

async function reviewPrograms(home: string): Promise<{ production: ProgramPlan; wrapped: ProgramPlan }> {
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
import { cap, emit, on, port, program, stop } from "@seatd/program";

export const Candidate = port<{subject:string}>("Candidate", {subject:"string"});
export const Finding = port<{subject:string,kind:string}>("Finding", {subject:"string",kind:"string"});
const Report = port("Report", {
  subject:"string", current:"string", tree:"string", suite:"string", complete:"boolean", passed:"boolean",
});
export const actions = { inspect: { input: Candidate.schema, outcomes: { Report: Report.schema } } };
export const CI = cap.program("ci", { ...${launch("production")}, actions });

export const review = [
  on({ when: Candidate, requests: [CI.actions.inspect] }, candidate => CI.actions.inspect(candidate)),
  on({ when: Report, emits: [Finding] }, receipt => emit(Finding, {
    subject: receipt.subject,
    kind: receipt.current === receipt.tree && receipt.suite === "sum-v1" && receipt.complete
      ? (receipt.passed ? "green" : "red") : "unknown",
  })),
];

export default program({
  name: "review", caps: [CI],
  rules: [
    on({ when: "program.started", emits: [Candidate] }, input => emit(Candidate, input)),
    ...review,
    on({ when: Finding, stops: ["reviewable", "not-ready"] }, finding =>
      finding.kind === "green" ? stop("reviewable", finding) : stop("not-ready", finding)),
  ],
});
`,
  );
  // Build production before loading or registering any optional authoring module.
  const production = await buildProgram(ordinary);
  await Bun.write(
    campaign,
    `
import { cap, emit, on, port, program, stop } from "@seatd/program";
import { exercise } from "@seatd/gym";
import { review, Candidate, Finding, CI, actions } from "./review.ts";

const fixture = cap.program("fixture", { ...${launch("fixture")}, actions });
const verified = port("Verified", { reward:"number", evidence:"string", end:"string", cleaned:"boolean" });
const missing = port("Missing", { reason:"string" });
const examiner = cap.program("examiner", {
  ...${launch("examiner")},
  actions: { grade: { input: Finding.schema, outcomes: { Verified: verified.schema, Missing: missing.schema } } },
});
const independentSuite = { examiner, verified, missing };
const trial = exercise("review-trial", {
  participant: review, input: Candidate, result: Finding, replaces: CI, world: fixture, labels: independentSuite,
});

export default program({
  name: "review-campaign", caps: trial.caps, specs: trial.specs,
  initial: trial.initial, limit: trial.limit, timeoutMs: trial.timeoutMs,
  rules: [
    on({ when: "program.started", emits: [trial.open] }, input => emit(trial.open, input)),
    ...trial.rules,
    on({ when: trial.graded, stops: ["graded"] }, result => stop("graded", result)),
    on({ when: trial.incomplete, stops: ["incomplete"] }, reason => stop("incomplete", reason)),
  ],
});
`,
  );
  const wrapped = await buildProgram(campaign, undefined, { modules: [await gymModule()] });
  return { production, wrapped };
}

export { reviewPrograms };
