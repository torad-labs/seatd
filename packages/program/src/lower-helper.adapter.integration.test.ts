import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram } from "./compiler.adapter.ts";

const HELPER_ROUTING_TS = `import { emit, port, stop } from "@seatd/program";
export const Retry = port<{ round: number }>("Retry", { round: "number" });
export function routeAttempt(score: number, threshold: number, nextRound: number) {
  const passed = score >= threshold;
  if (passed) {
    return stop("success", { finalScore: score, round: nextRound });
  }
  return emit(Retry, { round: nextRound });
}`;

const HELPER_MAIN_TS = `import { callerAction, choose, on, port, program, reduce, spec, stop } from "@seatd/program";
import { Retry, routeAttempt } from "./routing.ts";
const Scored = port<{ score: number }>("Scored", { score: "number" });
const ReviewGate = port("ReviewGate", {});
const runStep = callerAction("runStep", { round: "number", label: "string" });
const startNextRound = (round: number, prefix: string) => runStep({ round, label: \`\${prefix}-r\${round}\` });
const initial = { round: 1, threshold: 80, tag: "alpha" };
export default program({
  name: "helper-and-inferred-reads",
  mode: "attended",
  specs: [
    spec("auditMonitor", {
      isSealed: true,
      observes: ["Scored"],
      state: { sealedSecret: 99 },
      initial: "watching",
      states: { watching: { kind: "cold", on: { Scored: "watching" } } },
    }),
  ],
  effects: {
    runStep: { caller: true, input: { round: "number", label: "string" }, outcomes: { Scored: Scored.schema } },
  },
  initial,
  reducers: [reduce(Retry, (_state, event) => ({ round: event.round }))],
  rules: [
    on({ when: "program.started", requests: [runStep] }, (_ev, ctx) =>
      startNextRound(ctx.state.round, ctx.state.tag),
    ),
    on({ when: Scored, emits: [Retry], stops: ["success"] }, (ev, ctx) =>
      routeAttempt(ev.score, ctx.state.threshold, ctx.state.round + 1),
    ),
    on({ when: Retry, chooses: [ReviewGate], requests: [runStep], stops: ["failure"] }, (_ev, ctx) =>
      choose(ReviewGate, {
        context: ["tag"],
        options: { proceed: startNextRound(ctx.state.round, ctx.state.tag), abort: stop("failure") },
      }),
    ),
  ],
});`;

test("pure local and imported helpers return ControllerIntent branches and auto-infer reads while validating explicit and sealed reads", async () => {
  const plan = await withTree(
    { "routing.ts": HELPER_ROUTING_TS, "main.ts": HELPER_MAIN_TS },
    (tree: string) => buildProgram(`${tree}/main.ts`),
  );
  const startRule = plan.bank["program.started"];
  const scoredRule = plan.bank.Scored;
  const retryRule = plan.bank.Retry;
  expect(startRule !== undefined && "reads" in startRule && startRule.reads).toEqual(["round", "tag"]);
  expect(scoredRule !== undefined && "reads" in scoredRule && scoredRule.reads).toEqual([
    "round",
    "threshold",
  ]);
  expect(retryRule !== undefined && "reads" in retryRule && retryRule.reads).toEqual(["round", "tag"]);
  expect(scoredRule !== undefined && typeof scoredRule.intent !== "string" && scoredRule.intent.kind).toBe(
    "match",
  );

  const explicitMissingRead = HELPER_MAIN_TS.replace(
    'when: "program.started", requests: [runStep]',
    'when: "program.started", reads: ["round"], requests: [runStep]',
  );
  await expect(
    withTree({ "routing.ts": HELPER_ROUTING_TS, "bad-explicit.ts": explicitMissingRead }, (tree: string) =>
      buildProgram(`${tree}/bad-explicit.ts`),
    ),
  ).rejects.toThrow("undeclared or sealed state read");

  const sealedLeak = HELPER_MAIN_TS.replace(
    "startNextRound(ctx.state.round, ctx.state.tag)",
    "startNextRound(ctx.state.sealedSecret, ctx.state.tag)",
  );
  await expect(
    withTree({ "routing.ts": HELPER_ROUTING_TS, "bad-sealed.ts": sealedLeak }, (tree: string) =>
      buildProgram(`${tree}/bad-sealed.ts`),
    ),
  ).rejects.toThrow("undeclared or sealed state read");
});
