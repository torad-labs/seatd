import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/program/program";
import { type CheckObjective, compileProgram } from "@seatd/program/reactions";
import { simulateProgram } from "../src/composition/program-router.ts";
import type { Menu, Request } from "../src/run/reactions.types.ts";
import { accepted, CYLINDER_SERIAL, fixture, LIMIT_MS, open, send } from "./_observer.ts";

const source = program({
  name: "route",
  initial: { ready: false, privateNote: "internal" },
  reducers: [reduce({ id: "state", when: "measured" }, { ready: "ready" })],
  rules: [
    on({ id: "start", when: "program.started" }, ({ request }) => request("measure", {})),
    on({ id: "route", when: "measured" }, ({ request, choose }) =>
      choose("ready", { yes: request("check", {}), no: request("measure", {}) }),
    ),
    on({ id: "end", when: "verified" }, ({ stop }) => stop("success")),
  ],
});
const role = "analyst";
const id = "observed";
const objective: CheckObjective = {
  action: "measure",
  timeoutMs: LIMIT_MS,
  contract: {
    scope: "lot",
    limit: 3,
    proof: "verified",
    effects: {
      measure: { input: {}, outcomes: { measured: { ready: "boolean" } } },
      check: { input: {}, outcomes: { verified: {} } },
    },
  },
  policy: { rule: "route", role, checkpoint: "fixed", mode: "control", visible: ["ready"], limit: 1 },
};
const plan = compileProgram(source, objective);
const result = { application: "sample", outcome: "measured", fields: { ready: false } };
const check = { application: "verified", outcome: "verified", fields: {} };
const start: { action: string; id: string; plan: typeof plan; objective: CheckObjective; subject: string } = {
  action: "run",
  id,
  plan,
  objective,
  subject: CYLINDER_SERIAL,
};

test(
  "a role can choose only the offered route across restart, without receiving the outbox",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    {
      using _first = open(daemon);
      const { dispatch } = await accepted<{ dispatch: Request }>(daemon, start);
      const receipt = { ...result, request: dispatch };
      expect(await accepted(daemon, { action: "answer", receipt })).toMatchObject({
        cut: { phase: "choosing" },
      });
      expect(await send(daemon, { action: "menu", role: "clerk" })).toMatchObject({ ok: false });
    }
    using _second = open(daemon);
    const menu = await accepted<Menu>(daemon, { action: "menu", role });
    expect(menu).not.toHaveProperty("role");
    expect(menu.context).toEqual({ ready: false });
    const selection = {
      run: id,
      decision: "route",
      checkpoint: "fixed",
      revision: menu.revision,
      option: "yes",
    };
    const choose = { action: "select", role, selection };
    expect(await send(daemon, { ...choose, role: "clerk" })).toMatchObject({ ok: false });
    expect(await send(daemon, { ...choose, selection: { ...selection, revision: 0 } })).toMatchObject({
      ok: false,
    });
    const ack = await accepted(daemon, choose);
    expect(ack).toEqual({ accepted: true, revision: menu.revision });
    expect(await accepted(daemon, choose)).toEqual(ack);
    expect(await send(daemon, { ...choose, selection: { ...selection, option: "no" } })).toMatchObject({
      ok: false,
    });
    const { dispatch } = await accepted<{ dispatch: Request }>(daemon, { action: "recover" });
    expect(dispatch.action).toBe("check");
    await accepted(daemon, { action: "answer", receipt: { ...check, request: dispatch } });
    expect(await accepted(daemon, { action: "replay" })).toMatchObject({ disposition: "success" });
    expect(await accepted(daemon, { action: "decisions" })).toEqual([{ actor: role, selection }]);
  },
  LIMIT_MS,
);

test("simulation consumes only recorded options, and never invokes a policy", async () => {
  const history = await simulateProgram(plan, {
    subject: CYLINDER_SERIAL,
    reports: [result, check],
    selections: ["yes"],
  });
  expect(history.entries.at(-1)?.cut.disposition).toBe("success");
  expect(history.entries.filter(({ input }) => input.kind === "select")).toHaveLength(1);
  await expect(simulateProgram(plan, { subject: CYLINDER_SERIAL, reports: [result, check] })).rejects.toThrow(
    "Missing simulated selection",
  );
});

test("a forbidden selection terminates simulation with no fabricated application", async () => {
  const blocked = compileProgram(source, { ...objective, routes: [{ action: "check", forbid: true }] });
  const history = await simulateProgram(blocked, {
    subject: CYLINDER_SERIAL,
    reports: [result],
    selections: ["yes"],
  });
  expect(history.entries.at(-1)?.cut).toMatchObject({
    phase: "closed",
    disposition: "failure",
    forbidden: "check",
  });
  expect(history.entries.filter(({ input }) => input.kind === "dispatch")).toHaveLength(1);
});

test(
  "an exhausted shadow menu cannot take another answer or revive an old offer",
  async () => {
    await using resources = new AsyncDisposableStack();
    const daemon = await fixture(resources);
    using _host = open(daemon);
    const policy = {
      rule: "route",
      role,
      checkpoint: "fixed",
      mode: "shadow",
      visible: ["ready"],
      limit: 1,
    } as const;
    const goal = { ...objective, policy };
    const launched = await accepted<{ dispatch: Request }>(daemon, {
      ...start,
      objective: goal,
      plan: compileProgram(source, goal),
    });
    const first = { ...result, request: launched.dispatch };
    const next = await accepted<{ dispatch: Request }>(daemon, { action: "answer", receipt: first });
    const { run, decision, revision, checkpoint } = await accepted<Menu>(daemon, { action: "menu", role });
    const selection = { run, decision, revision, checkpoint, option: "no" };
    const receipt = { ...result, request: next.dispatch, application: "second", fields: { ready: true } };
    await accepted(daemon, { action: "answer", receipt });
    expect(await send(daemon, { action: "menu", role })).toMatchObject({ ok: false });
    expect(await send(daemon, { action: "select", role, selection })).toMatchObject({ ok: false });
    expect(await accepted(daemon, { action: "decisions" })).toEqual([]);
  },
  LIMIT_MS,
);
