import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram } from "./compiler.adapter.ts";
import { evalExpr } from "./expr-eval.policy.ts";

test("a payload field named length is read as that field, and an array's length is counted", async () => {
  const entry = `import { on, port, program, reduce, stop } from "@seatd/program";
    const Measured = port("Measured", { length: "number", parts: { kind: "array", element: "string", maxLength: 8 } });
    const lengthOf = (sample: { length: number }) => sample.length;
    export default program({
      name: "measure",
      effects: { measure: { input: {}, outcomes: { Measured: Measured.schema } } },
      initial: { whole: 0, helped: 0, taken: 0, parts: 0 },
      reducers: [
        reduce(Measured, (state, event) => {
          const { length } = event;
          return { whole: event.length, helped: lengthOf(event), taken: length, parts: event.parts.length };
        }),
      ],
      rules: [
        on({ id: "open", when: "program.started" }, ({ request }) => request("measure", {})),
        on({ id: "close", when: Measured, stops: ["success"] }, () => stop("success")),
      ],
    });`;
  const plan = await withTree({ "plan.ts": entry }, (tree) => buildProgram(`${tree}/plan.ts`));
  const sample = { length: 40, parts: ["left", "right"] };
  const computed = Object.entries(plan.reducers?.Measured?.compute ?? {}).map(([key, expression]) => [
    key,
    evalExpr(expression, { state: {}, event: sample }),
  ]);
  expect(Object.fromEntries(computed)).toEqual({
    whole: sample.length,
    helped: sample.length,
    taken: sample.length,
    parts: sample.parts.length,
  });
});
