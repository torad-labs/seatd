import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram, type Fields } from "@seatd/workflow/reactions";
import { decide } from "./choice.policy.ts";
import { launch } from "./program.service.ts";
import { advance, initial, replay } from "./reactions.policy.ts";
import type { Admission, Cut, Entry, Input, Selection } from "./reactions.types.ts";

const source = program({
  name: "kiln",
  initial: { privateLot: "x", warm: false },
  reducers: [reduce({ id: "reading", when: "measured" }, { warm: "hot" })],
  rules: [
    on({ id: "begin", when: "program.started" }, ({ request }) => request("measure", {})),
    on({ id: "adjust", when: "measured" }, ({ request, choose }) =>
      choose("warm", { yes: request("inspect", {}), no: request("measure", {}) }),
    ),
    on({ id: "finish", when: "verified" }, ({ stop }) => stop("success")),
  ],
});

const measure = { input: {}, outcomes: { measured: { hot: "boolean" } } } as const;
const contract = {
  scope: "oven",
  proof: "verified",
  limit: 4,
  effects: { measure, inspect: { input: {}, outcomes: { verified: {} } } },
} as const;
const policy = {
  rule: "adjust",
  role: "operator",
  checkpoint: "winter",
  visible: ["warm"],
  limit: 1,
  mode: "control",
} as const;
const goal: CheckObjective = { action: "measure", timeoutMs: 100, contract, policy };

class Trace {
  readonly admission: Admission;
  readonly started = 0;
  readonly entries: Entry[] = [];
  cut: Cut;

  constructor(objective: CheckObjective = goal) {
    const plan = compileProgram(source, objective);
    this.admission = launch({ plan, run: "a", input: "lot" }, "worker");
    this.cut = initial(this.admission, this.started);
    this.step({ kind: "reduce" });
  }

  step(input: Input, at = 1): Cut {
    const step = { input, at, seq: this.entries.length + 1 };
    this.cut = advance(this.admission, this.cut, step);
    this.entries.push({ ...step, cut: this.cut });
    return this.cut;
  }

  report(outcome: string, fields: Fields): Cut {
    const { request } = this.step({ kind: "dispatch", binding: this.admission.binding });
    if (!request) {
      throw new Error("Expected a request");
    }
    const application = String(this.entries.length);
    this.step({ kind: "receipt", receipt: { request, application, outcome, fields } });
    return this.step({ kind: "reduce" });
  }

  answer(option: Selection["option"]): Extract<Input, { kind: "select" }> {
    const selection = {
      run: "a",
      decision: "adjust",
      revision: this.entries.length,
      checkpoint: "winter",
      option,
    };
    return { kind: "select", actor: "operator", selection };
  }
}

test("only the current address and authenticated principal can commit a post-patch choice", () => {
  const trace = new Trace();
  const cut = trace.report("measured", { hot: true });
  const answer = trace.answer("no");
  expect(cut.phase).toBe("choosing");
  expect(cut.choice?.context).toEqual({ warm: true });
  expect(cut.choice?.options).toEqual(["yes", "no"]);
  expect(cut.choice?.revision).toBe(trace.entries.length);
  expect(() => trace.step({ kind: "reduce" })).toThrow();
  expect(() => trace.step({ kind: "dispatch", binding: trace.admission.binding })).toThrow();
  expect(() => trace.step({ ...answer, actor: "viewer" })).toThrow();
  for (const patch of [
    { run: "b" },
    { decision: "other" },
    { checkpoint: "old" },
    { revision: 1 },
    { role: "host" },
  ]) {
    const selection = { ...answer.selection, ...patch };
    expect(() => trace.step({ ...answer, selection })).toThrow();
  }
  expect(trace.step(answer)).toMatchObject({
    phase: "committed",
    request: { action: "measure" },
    selection: answer.selection,
    actor: answer.actor,
  });
  expect(() => trace.step(answer)).toThrow();
  expect(trace.report("measured", { hot: true }).disposition).toBe("exhausted");
  expect(replay(trace)).toEqual(trace.cut);
});

test("replay follows the host override, rejects substitution, and still needs proof", () => {
  const trace = new Trace();
  trace.report("measured", { hot: false });
  const answer = { ...trace.answer("yes"), actor: "host" };
  expect(trace.step(answer).request?.action).toBe("inspect");
  expect(trace.report("verified", {}).disposition).toBe("success");
  expect(replay(trace)).toEqual(trace.cut);
  const entries = trace.entries.map((entry): Entry => {
    if (entry.input.kind !== "select") {
      return entry;
    }
    const selection = { ...entry.input.selection, option: "no" } as const;
    return { ...entry, input: { ...entry.input, selection } };
  });
  expect(() => replay({ ...trace, entries })).toThrow("Diverged");
});

test("expiry and cancellation both fence late control answers", () => {
  const trace = new Trace();
  const { deadline } = trace.report("measured", { hot: true });
  const answer = trace.answer("yes");
  expect(() => trace.step(answer, deadline)).toThrow();
  expect(trace.step({ kind: "expire" }, deadline).disposition).toBe("expired");
  expect(trace.cut.choice).toBeUndefined();
  expect(() => trace.step(answer, deadline)).toThrow();
  const cancelled = new Trace();
  cancelled.report("measured", { hot: true });
  cancelled.step({ kind: "invalidate", reason: "cancelled", version: 1 });
  expect(cancelled.cut.choice).toBeUndefined();
  expect(() => cancelled.step(answer)).toThrow();
  expect(replay(cancelled).disposition).toBe("invalidated");
});

test("a shadow has no vote and cannot halt the program when its allowance runs out", () => {
  const trace = new Trace({ ...goal, policy: { ...policy, mode: "shadow" } });
  const first = trace.report("measured", { hot: false });
  expect(first.choice?.context).toEqual({ warm: false });
  expect(first.selection).toEqual(trace.answer("no").selection);
  expect(first.request?.action).toBe("measure");
  expect(() => trace.step(trace.answer("yes"))).toThrow();
  expect(trace.report("measured", { hot: true }).request?.action).toBe("inspect");
  expect(trace.cut.choice).toBeUndefined();
  trace.report("verified", {});
  expect(replay(trace).disposition).toBe("success");
});

test("a redirected operation proves only the effective action; a forbidden duty never leaves the run", () => {
  const redirected: CheckObjective = {
    ...goal,
    contract: { ...contract, effects: { ...contract.effects, mirror: measure } },
    duties: [{ id: "release", action: "publish", after: [] }],
    routes: [
      { action: "measure", redirect: "mirror" },
      { action: "publish", forbid: true },
    ],
  };
  const trace = new Trace(redirected);
  const direct = new Trace();
  const { request } = trace.cut;
  expect(request).toMatchObject({ proposed: "measure", action: "mirror", family: "mirror" });
  expect(request?.operation).not.toBe(direct.cut.request?.operation);
  expect(request?.fingerprint).not.toBe(direct.cut.request?.fingerprint);
  trace.report("measured", { hot: true });
  trace.step(trace.answer("yes"));
  const end = trace.report("verified", {});
  expect(end).toMatchObject({ phase: "closed", disposition: "failure", forbidden: "publish" });
  expect(end.request).toBeUndefined();
  expect(end.proofs?.map((proof) => proof.receipt.request.action)).toEqual(["inspect"]);
  expect(replay(trace)).toEqual(end);
  const veto = new Trace({
    ...redirected,
    routes: [
      { action: "measure", redirect: "mirror" },
      { action: "measure", forbid: true },
    ],
  });
  expect(veto.cut.disposition).toBe("failure");
  expect(veto.cut.request).toBeUndefined();
});

test("a public observation narrows the pinned menu without exposing hidden state", () => {
  const trace = new Trace();
  const rule = source.rules.find((entry) => entry.id === "adjust");
  if (!rule) {
    throw new Error("Missing adjustment rule");
  }
  const offer = (moves: string[]): ReturnType<typeof decide> =>
    decide(
      trace.admission,
      { ...trace.cut, values: source.initial },
      {
        rule,
        seq: 2,
        options: ["open", "close"],
        view: { moves, page: "catalog" },
      },
    );
  expect(offer(["close"]).cut.choice).toEqual(
    expect.objectContaining({
      options: ["close"],
      context: { moves: ["close"], page: "catalog" },
    }),
  );
  for (const invalid of [[], ["open", "open"], ["publish"]]) {
    expect(() => offer(invalid)).toThrow("admitted menu");
  }
});
