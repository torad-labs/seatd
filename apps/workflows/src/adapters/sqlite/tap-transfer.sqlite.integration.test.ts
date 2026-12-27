import { expect, test } from "bun:test";
import { cap, on, program } from "@seatd/program/program";
import { compileProgram, type ReactionPlan } from "@seatd/program/reactions";
import { storeDirectory } from "./_tap.ts";
import { verifiedPlan } from "./_verified-plan.ts";
import { reactions } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const outcome = {
  subject: "string",
  code: "string",
  split: "string",
  suite: "string",
  comparison: "string",
  applied: "string",
  proposed: "string",
  unassisted: "boolean",
  baselineClean: "boolean",
  completeContributors: "boolean",
} as const;
const provider = {
  cmd: ["checker"],
  io: "jsonl",
  actions: { inspect: { input: {}, outcomes: { inspected: outcome } } },
} as const;
const transfer = {
  on: "inspected",
  issuer: "checker",
  suite: "transfer",
  label: "gain",
  translate: { valid: "accepted" },
  values: { accepted: 1 },
  credit: { via: "operation.decision", role: "author", policy: "transfer@1" },
} as const;

test("transfer uses the paired comparison, not declared recipient weights", () => {
  expect(observation("transfer", "training").bound).toContain("paired-panel");
  const credit = { ...transfer.credit, weights: { author: 1 } };
  expect(() => cap.program("checker", { ...provider, signals: [{ ...transfer, credit }] })).toThrow();
});

function inspectionPlan(): ReactionPlan {
  const checker = cap.program("checker", {
    ...provider,
    signals: [
      transfer,
      { ...transfer, suite: "player", label: "result", credit: { ...transfer.credit, policy: "isolated@1" } },
    ],
  });
  return compileProgram(
    program({
      name: "evaluation",
      caps: [checker],
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) =>
          request("checker.inspect", {}, { cap: "checker" }),
        ),
        on({ id: "done", when: "inspected" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

function observation(suite: string, split: string): { manual: string; bound: string } {
  using dir = storeDirectory();
  using store = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const plan = verifiedPlan(inspectionPlan());
  const journal = reactions(store);
  const id = "exercise";
  const binding = { launch: id, realm: { run: id, id, revision: 1 }, child: id, generation: 1 };
  journal.admit(
    {
      principal: "host",
      launchKey: id,
      binding,
      input: "document",
      version: 1,
      plan,
      objective: plan.objective,
    },
    0,
  );
  const taps = new Taps(store);
  taps.activate(id);
  const request = journal.commit(id, 0, { input: { kind: "reduce" }, at: 1 })?.request;
  if (!request) {
    throw new Error("Missing transfer inspection");
  }
  journal.commit(id, 1, { input: { kind: "dispatch", binding }, at: 2 });
  const fields = {
    subject: "lesson",
    code: "valid",
    suite,
    split,
    comparison: "paired-panel",
    applied: "patch",
    proposed: "patch",
    unassisted: true,
    baselineClean: true,
    completeContributors: true,
  };
  const receipt = { request, application: "applied", outcome: "inspected", fields };
  journal.commit(id, 2, { input: { kind: "receipt", receipt }, at: 3 });
  return reports(taps, id);
}

function reports(taps: Taps, id: string): { manual: string; bound: string } {
  const query = { action: "deltas", id, revision: 1, after: 0, limit: 4 };
  const profile = {
    id: "manual",
    revision: 1,
    reader: "observer",
    retention: 4,
    fields: ["receipt.fields.comparison"],
  };
  taps.submit({ id, action: "subscribe", profile }, "host");
  return {
    manual: JSON.stringify(taps.submit({ ...query, subscriber: profile.id }, "observer")),
    bound: JSON.stringify(taps.submit({ ...query, subscriber: "binding-checker" }, "host")),
  };
}

const hidden = /lesson|paired-panel|snapshot/u;
const sealed = /lesson|paired-panel|snapshot|exam/u;

test("one issuer's player channel cannot inherit its transfer panel", () => {
  const permitted = observation("transfer", "training");
  const player = observation("player", "train");
  const other = observation("other", "train");
  const exam = observation("transfer", "exam");
  for (const report of [permitted, player, other, exam]) {
    expect(report.manual).not.toContain("paired-panel");
  }
  expect(permitted.bound).toContain("paired-panel");
  expect(player.bound).toContain("patch");
  expect(player.bound).not.toContain("paired-panel");
  expect(other.bound).not.toMatch(hidden);
  expect(exam.bound).not.toMatch(sealed);
});
