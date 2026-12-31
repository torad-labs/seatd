import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram, buildSource } from "./compiler.adapter.ts";
import { compose, fragment } from "./fragments.ts";
import type { ProgramPlan, Source } from "./program.types.ts";
import { compileProgram, verifyReactions } from "./reactions.policy.ts";

const DELAYED_POLLER_SOURCE = `import { callerAction, delay, emit, on, port, program, reduce, stop } from "@seatd/program";
const PollTick = port<{ attempt: number }>("PollTick", { attempt: "number" });
const PollPending = port<{ attempt: number }>("PollPending", { attempt: "number" });
const PollReady = port<{ output: string }>("PollReady", { output: "string" });
const checkStatus = callerAction("checkStatus", { attempt: "number" });

export default program({
  name: "delayed-poller",
  limit: 6,
  timeoutMs: 120_000,
  effects: {
    checkStatus: {
      caller: true,
      input: { attempt: "number" },
      outcomes: { PollPending: PollPending.schema, PollReady: PollReady.schema },
    },
  },
  initial: { attempts: 0 },
  reducers: [reduce(PollPending, (_state, ev) => ({ attempts: ev.attempt }))],
  rules: [
    on({ when: "program.started", emits: [PollTick] }, () => delay(250, emit(PollTick, { attempt: 1 }))),
    on({ when: PollTick, requests: [checkStatus] }, (ev) => checkStatus({ attempt: ev.attempt })),
    on({ when: PollPending, emits: [PollTick], stops: ["failure"] }, (_ev, ctx) =>
      ctx.state.attempts < 3
        ? delay("2s", emit(PollTick, { attempt: ctx.state.attempts + 1 }))
        : stop("failure"),
    ),
    on({ when: PollReady, stops: ["success"] }, (ev) =>
      delay("1s", stop("success", { output: ev.output })),
    ),
  ],
});`;

test("delay(duration, exitIntent) lowers ms numbers and s/m/h literals without dummy awakeable ports and qualifies across fragments", async () => {
  const { plan, rawSource } = await withTree(
    { "poller.ts": DELAYED_POLLER_SOURCE },
    async (tree: string): Promise<{ readonly plan: ProgramPlan; readonly rawSource: Source }> => {
      const builtPlan = await buildProgram(`${tree}/poller.ts`);
      const builtRaw: Source = JSON.parse(JSON.stringify(await buildSource(`${tree}/poller.ts`)));
      return { plan: builtPlan, rawSource: builtRaw };
    },
  );

  expect(plan.objective.contract?.awakeables).toBeUndefined();
  expect(plan.bank["program.started"]?.intent).toEqual({
    kind: "awakeable",
    isTimer: true,
    port: "check.timer",
    deadlineMs: 250,
    onExpire: {
      kind: "emit",
      port: "PollTick",
      payload: { attempt: { op: "lit", value: 1 } },
    },
  });
  expect(verifyReactions(JSON.parse(JSON.stringify(plan)), plan.objective)).toEqual(plan);

  const composed = compose("host", [fragment("poller", rawSource)], { terminals: ["poller"] });
  const composedPlan = compileProgram(composed);
  expect(composedPlan.bank.PollPending).toMatchObject({
    reads: ["poller.attempts"],
  });
});

const ZERO_DELAY_SOURCE = `import { callerAction, delay, on, program, stop } from "@seatd/program";
const act = callerAction("act", {});
export default program({
  name: "bad-delay",
  effects: { act: { caller: true, input: {}, outcomes: { Done: {} } } },
  rules: [
    on({ when: "program.started", requests: [act] }, () => delay(0, act({}))),
    on({ when: "Done", stops: ["success"] }, () => stop("success")),
  ],
});`;

const UNCERTIFIED_DELAY_SOURCE = `import { callerAction, delay, emit, on, port, program, stop } from "@seatd/program";
const Shortcut = port("Shortcut", {});
const act = callerAction("act", {});
export default program({
  name: "uncertified-delay",
  effects: { act: { caller: true, input: {}, outcomes: { Done: {} } } },
  rules: [
    on({ when: "program.started", emits: [Shortcut], requests: [act] }, (ev) =>
      ev.subject === "skip" ? delay("5s", emit(Shortcut, {})) : act({}),
    ),
    on({ when: Shortcut, stops: ["success"] }, () => stop("success")),
    on({ when: "Done", stops: ["success"] }, () => stop("success")),
  ],
});`;

const RECEIPT_BYPASS_SOURCE = `import { callerAction, delay, on, program, stop } from "@seatd/program";
const verify = callerAction("verify", {});
const finish = callerAction("finish", {});
export default program({
  name: "delay-receipt-bypass",
  requiredReceipts: [{ action: "verify", outcome: "Verified" }],
  effects: {
    verify: { caller: true, input: {}, outcomes: { Verified: {} } },
    finish: { caller: true, input: {}, outcomes: { Finished: {} } },
  },
  rules: [
    on({ when: "program.started", requests: [verify, finish] }, (ev) =>
      ev.subject === "skip" ? finish({}) : verify({}),
    ),
    on({ when: "Verified", requests: [finish] }, () => finish({})),
    on({ when: "Finished", stops: ["success"] }, () => delay("1s", stop("success"))),
  ],
});`;

test("delay rejects non-positive durations, uncertified startup success, and requiredReceipt bypasses", async () => {
  await expect(
    withTree({ "zero.ts": ZERO_DELAY_SOURCE }, (tree: string) => buildProgram(`${tree}/zero.ts`)),
  ).rejects.toThrow("expected finite positive delay");
  await expect(
    withTree({ "uncertified.ts": UNCERTIFIED_DELAY_SOURCE }, (tree: string) =>
      buildProgram(`${tree}/uncertified.ts`),
    ),
  ).rejects.toThrow("program.started → Shortcut: missing independent proof");
  await expect(
    withTree({ "bypass.ts": RECEIPT_BYPASS_SOURCE }, (tree: string) => buildProgram(`${tree}/bypass.ts`)),
  ).rejects.toThrow("MISSING_RECEIPT");
});
