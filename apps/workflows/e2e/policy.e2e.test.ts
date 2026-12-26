import { expect, test } from "bun:test";
import { on, program, reduce } from "@seatd/workflow/program";
import { type CheckObjective, compileProgram } from "@seatd/workflow/reactions";
import { simulateProgram } from "../src/composition/programs.ts";
import type { Menu, Request } from "../src/run/reactions.types.ts";
import { accepted, fixture, LIMIT_MS, open, SECRET, send } from "./_observer.ts";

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
  subject: SECRET,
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
    subject: SECRET,
    reports: [result, check],
    selections: ["yes"],
  });
  expect(history.entries.at(-1)?.cut.disposition).toBe("success");
  expect(history.entries.filter(({ input }) => input.kind === "select")).toHaveLength(1);
  await expect(simulateProgram(plan, { subject: SECRET, reports: [result, check] })).rejects.toThrow(
    "Missing simulated selection",
  );
});
