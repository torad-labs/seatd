import { expect, test } from "bun:test";
import { cap, on, program } from "@seatd/program/program";
import { compileProgram } from "@seatd/program/reactions";
import { reactions } from "./reactions.sqlite.ts";
import { Taps } from "./taps.sqlite.ts";
import { WorkflowStore } from "./workflows.sqlite.ts";

const outcome = {
  subject: "string", code: "string", split: "string", suite: "string", comparison: "string",
  servedCheckpoint: "string", unassisted: "boolean",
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
  const credit = { ...transfer.credit, weights: { author: 1 } };
  expect(() => cap.program("checker", { ...provider, signals: [{ ...transfer, credit }] })).toThrow();
});

function observation(suite: string, split: string): string {
  using store = new WorkflowStore(":memory:");
  const checker = cap.program("checker", {
    ...provider,
    signals: [
      transfer,
      { ...transfer, suite: "player", label: "result", credit: { ...transfer.credit, policy: "isolated@1" } },
    ],
  });
  const plan = compileProgram(program({
    name: "evaluation",
    caps: [checker],
    rules: [
      on({ id: "begin", when: "program.started" }, ({ request }) =>
        request("checker.inspect", {}, { cap: "checker" }),
      ),
      on({ id: "done", when: "inspected" }, ({ stop }) => stop("success")),
    ],
  }));
  const journal = reactions(store);
  const id = "exercise";
  const binding = { launch: id, realm: { run: id, id, revision: 1 }, child: id, generation: 1 };
  journal.admit({
    principal: "host", launchKey: id, binding, input: "document", version: 1, plan, objective: plan.objective,
  }, 0);
  const taps = new Taps(store);
  taps.activate(id);
  const request = journal.commit(id, 0, { input: { kind: "reduce" }, at: 1 })?.request;
  if (!request) {
    throw new Error("Missing transfer inspection");
  }
  journal.commit(id, 1, { input: { kind: "dispatch", binding }, at: 2 });
  const fields = {
    subject: "lesson", code: "valid", suite, split, comparison: "paired-panel",
    servedCheckpoint: "snapshot", unassisted: true,
  };
  const receipt = { request, application: "applied", outcome: "inspected", fields };
  journal.commit(id, 2, { input: { kind: "receipt", receipt }, at: 3 });
  const query = { action: "deltas", id, revision: 1, after: 0, limit: 4 };
  const profile = {
    id: "manual", revision: 1, reader: "observer", retention: 4, fields: ["receipt.fields.comparison"],
  };
  taps.submit({ id, action: "subscribe", profile }, "host");
  expect(JSON.stringify(taps.submit({ ...query, subscriber: profile.id }, "observer"))).not.toContain("paired-panel");
  return JSON.stringify(taps.submit({ ...query, subscriber: "binding-checker" }, "host"));
}

test("one issuer's player channel cannot inherit its transfer panel", () => {
  expect(observation("transfer", "training")).toContain("paired-panel");
  const player = observation("player", "train");
  expect(player).toContain("snapshot");
  expect(player).not.toContain("paired-panel");
  expect(observation("other", "train")).not.toMatch(/lesson|paired-panel|snapshot/u);
  expect(observation("transfer", "exam")).not.toMatch(/lesson|paired-panel|snapshot|exam/u);
});
