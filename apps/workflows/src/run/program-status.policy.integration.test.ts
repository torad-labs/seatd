import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/program/program";
import {
  type CheckObjective,
  compileProgram,
  compileReactions,
  type ReactionPlan,
} from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { checkChildGrants } from "./attachment-realm.policy.ts";
import { launch } from "./program.service.ts";
import { programStatus } from "./program-status.policy.ts";
import { advance, initial, replay } from "./reactions.policy.ts";
import type { Entry, Input } from "./reactions.types.ts";

const TIMEOUT = 100;
const LATE = 1_000_000;

interface PlanCheck {
  readonly stderr: string;
  readonly exitCode: number;
  readonly reply: { readonly ok: true; readonly objective: CheckObjective };
}

async function checkPlan(plan: ReactionPlan): Promise<PlanCheck> {
  using directory = replayDirectory();
  const path = `${directory.path}/plan.json`;
  await Bun.write(path, JSON.stringify(plan));
  const entry = `${import.meta.dir}/../main.ts`;
  const result = Bun.spawnSync([process.execPath, "--no-install", entry, "client", "check", path]);
  return {
    stderr: result.stderr.toString(),
    exitCode: result.exitCode,
    reply: JSON.parse(result.stdout.toString()),
  };
}

test("an idle service accepts work after the original horizon and replay reproduces its stop", async () => {
  const objective: CheckObjective = {
    mode: "service",
    action: "inspect",
    timeoutMs: TIMEOUT,
    requires: [{ id: "work", producer: "feed", generation: 1, after: [] }],
  };
  const source = compileReactions(
    "reader",
    [
      { id: "open", when: "program.started", intent: "inspect" },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "reject", when: "check.failed", intent: "failure" },
      { id: "lost", when: "check.unknown", intent: "uncertain" },
      { id: "late", when: "check.expired", intent: "expired" },
    ],
    { objective },
  );
  const check = await checkPlan(source);
  expect(check).toMatchObject({ stderr: "", exitCode: 0, reply: { ok: true, objective: source.objective } });
  const plan = { ...source, objective: check.reply.objective };
  const admission = launch({ plan, input: "document", run: "reader" }, "reader");
  let cut = initial(admission, 0);
  expect(programStatus(cut).status).toBe("ready");
  const entries: Entry[] = [];
  function step(input: Input): void {
    const event = { input, seq: entries.length + 1, at: LATE };
    cut = advance(admission, cut, event);
    entries.push({ ...event, cut });
  }
  step({
    kind: "observe",
    fact: {
      id: "work",
      producer: "feed",
      generation: 1,
      version: 1,
      subject: "document",
      reference: "rev-2",
      isPositive: true,
    },
  });
  step({ kind: "reduce" });
  expect(cut.deadline).toBe(LATE + TIMEOUT);
  step({ kind: "invalidate", reason: "cancelled", version: 1 });
  expect(replay({ admission, entries, started: 0 })).toMatchObject({
    phase: "closed",
    invalidated: "cancelled",
  });
  expect(() => step({ kind: "invalidate", reason: "cancelled", version: 1 })).toThrow();
});

function attendedPlan(): ReactionPlan {
  const objective: CheckObjective = {
    mode: "attended",
    action: "scan",
    timeoutMs: TIMEOUT,
    policy: { rule: "pick", role: "operator", checkpoint: "v1", visible: ["ok"], limit: 1, mode: "human" },
    contract: {
      scope: "desk",
      proof: "verified",
      limit: 3,
      effects: {
        scan: { input: {}, outcomes: { scanned: { valid: "boolean" } } },
        verify: { input: {}, outcomes: { verified: {} } },
      },
    },
  };
  return compileProgram(
    program({
      name: "review",
      initial: { ok: false },
      reducers: [reduce({ id: "record", when: "scanned" }, { ok: "valid" })],
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) => request("scan", {})),
        on({ id: "pick", when: "scanned" }, ({ choose, request }) =>
          choose("ok", { yes: request("verify", {}), no: request("scan", {}) }),
        ),
        on({ id: "done", when: "verified" }, ({ stop }) => stop("success")),
      ],
    }),
    objective,
  );
}

test("an attended decision names its owner and accepts a late answer exactly once", async () => {
  const source = attendedPlan();
  const check = await checkPlan(source);
  expect(check).toMatchObject({ stderr: "", exitCode: 0, reply: { ok: true, objective: source.objective } });
  const plan = { ...source, objective: check.reply.objective };
  const admission = launch({ plan, input: "document", run: "review" }, "review");
  const committed = advance(admission, initial(admission, 0), { seq: 1, at: 1, input: { kind: "reduce" } });
  const sent = advance(admission, committed, {
    seq: 2,
    at: 2,
    input: { kind: "dispatch", binding: admission.binding },
  });
  if (!sent.request) {
    throw new Error("No scan to answer");
  }
  const answered = advance(admission, sent, {
    seq: 3,
    at: 3,
    input: {
      kind: "receipt",
      receipt: {
        request: sent.request,
        application: "scan-1",
        outcome: "scanned",
        fields: { valid: true },
      },
    },
  });
  const parked = advance(admission, answered, { seq: 4, at: 4, input: { kind: "reduce" } });
  expect(programStatus(parked)).toMatchObject({
    status: "parked",
    owner: "operator",
    reason: "pick",
    cancel: true,
  });
  const input: Input = {
    kind: "select",
    actor: "operator",
    selection: {
      run: "review",
      decision: "pick",
      revision: 4,
      checkpoint: "v1",
      option: "yes",
    },
  };
  const resumed = advance(admission, parked, { seq: 5, at: LATE, input });
  expect(resumed).toMatchObject({
    phase: "committed",
    request: { action: "verify" },
    deadline: LATE + TIMEOUT,
  });
  expect(() => advance(admission, resumed, { seq: 6, at: LATE, input })).toThrow();
});

test("the enclosing objective and port independently bound a nested program's grant", async () => {
  const realmPolicy = { grants: [{ target: "catalog", mode: "observe" }] } as const;
  const objective = { action: "inspect", timeoutMs: 1000, realmPolicy };
  const source = compileReactions(
    "reader",
    [
      { id: "start", when: "program.started", intent: "inspect" },
      { id: "accept", when: "check.passed", intent: "success" },
      { id: "reject", when: "check.failed", intent: "failure" },
      { id: "lost", when: "check.unknown", intent: "uncertain" },
      { id: "late", when: "check.expired", intent: "expired" },
    ],
    { objective },
  );
  const check = await checkPlan(source);
  expect(check).toMatchObject({ stderr: "", exitCode: 0, reply: { ok: true, objective: source.objective } });
  const plan = { ...source, objective: check.reply.objective };
  const port = { id: "review", realmPolicy };
  const other = { grants: [{ target: "different", mode: "exclusive" }] } as const;
  expect(() => checkChildGrants(objective, port, plan)).not.toThrow();
  expect(() => checkChildGrants({ ...objective, realmPolicy: other }, port, plan)).toThrow("howToGrant");
  expect(() => checkChildGrants(objective, { id: port.id }, plan)).toThrow("realmDenied");
  expect(() => checkChildGrants(objective, { ...port, realmPolicy: other }, plan)).toThrow("catalog");
});
