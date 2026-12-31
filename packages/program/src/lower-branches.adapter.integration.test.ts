import { expect, test } from "bun:test";
import { withTree } from "./_compiler-tree.ts";
import { buildProgram } from "./compiler.adapter.ts";
import { type Expr, isStateValue, MAX_EXPR_DEPTH, type StateValue, validateExpr } from "./expr.policy.ts";
import { evalExpr } from "./expr-eval.policy.ts";

const DEEP_FIELD_COUNT = 40;
const COALESCE_FALLBACK = 999;
const NEGATIVE_SAMPLE = -3;
const POSITIVE_SAMPLE = 4;
const VALID_MAP_SCORE = 42;

function exprTreeDepth(expression: unknown): number {
  if (expression === null || typeof expression !== "object") {
    return 0;
  }
  let deepest = 0;
  for (const child of Object.values(expression)) {
    if (Array.isArray(child)) {
      for (const nested of child) {
        deepest = Math.max(deepest, exprTreeDepth(nested));
      }
    } else if (child !== null && typeof child === "object" && "op" in child) {
      deepest = Math.max(deepest, 1 + exprTreeDepth(child));
    }
  }
  return deepest;
}

function buildBalancedProgramSource(): string {
  const initialEntries = Array.from({ length: DEEP_FIELD_COUNT }, (_, idx) => `f${idx}: ${idx}`).join(", ");
  const spans = Array.from({ length: DEEP_FIELD_COUNT }, (_, idx) => `f${idx}=\${state.f${idx}}`).join("|");
  const concatChain = Array.from({ length: DEEP_FIELD_COUNT }, (_, idx) => `state.f${idx}`).join(' + ":" + ');
  const numericChain = Array.from({ length: DEEP_FIELD_COUNT }, (_, idx) => `state.f${idx}`).join(" + ");
  const coalesceChain = Array.from({ length: DEEP_FIELD_COUNT }, (_, idx) => `event.c${idx}`).join(" ?? ");
  return `import { callerAction, on, port, program, reduce, stop } from "@seatd/program";
    const Sampled = port("Sampled", {});
    const ask = callerAction("ask", {});
    export default program({
      name: "balanced-trees",
      effects: { ask: { caller: true, input: {}, outcomes: { Sampled: {} } } },
      initial: { ${initialEntries}, tpl: "", cat: "", lMix: "", rMix: "", summed: 0, coal: 0 },
      reducers: [
        reduce(Sampled, (state, event) => ({
          tpl: \`${spans}\`,
          cat: "head:" + ${concatChain},
          lMix: "tag-" + 1 + 2 + 3,
          rMix: 1 + 2 + "-tag-" + 3 + 4,
          summed: ${numericChain},
          coal: ${coalesceChain} ?? ${COALESCE_FALLBACK},
        })),
      ],
      rules: [
        on({ when: "program.started", requests: [ask] }, () => ask({})),
        on({ when: Sampled, stops: ["success"] }, () => stop("success")),
      ],
    });`;
}

test("multi-field template literals, long + chains, and ?? chains lower to balanced trees below MAX_EXPR_DEPTH", async () => {
  const source = buildBalancedProgramSource();
  const plan = await withTree({ "balanced.ts": source }, (tree: string) =>
    buildProgram(`${tree}/balanced.ts`),
  );
  const compute = plan.reducers?.Sampled?.compute;
  if (!compute) {
    throw new Error("Expected lowered Sampled compute map");
  }
  for (const fieldExpr of Object.values(compute)) {
    validateExpr(fieldExpr);
    expect(exprTreeDepth(fieldExpr)).toBeLessThanOrEqual(MAX_EXPR_DEPTH / 2);
  }
  const state = Object.fromEntries(Array.from({ length: DEEP_FIELD_COUNT }, (_, idx) => [`f${idx}`, idx]));
  const evalField = (key: string, event: Readonly<Record<string, StateValue>> = {}): StateValue => {
    const target: Expr | undefined = compute[key];
    if (!target) {
      throw new Error(`Missing compute key ${key}`);
    }
    return evalExpr(target, { state, event });
  };
  expect(evalField("tpl")).toBe(
    Array.from({ length: DEEP_FIELD_COUNT }, (_, idx) => `f${idx}=${idx}`).join("|"),
  );
  expect(evalField("cat")).toBe(
    `head:${Array.from({ length: DEEP_FIELD_COUNT }, (_, idx) => String(idx)).join(":")}`,
  );
  expect(evalField("lMix")).toBe("tag-123");
  expect(evalField("rMix")).toBe("3-tag-34");
  expect(evalField("summed")).toBe(((DEEP_FIELD_COUNT - 1) * DEEP_FIELD_COUNT) / 2);
  expect(evalField("coal", { c25: 0, c30: VALID_MAP_SCORE })).toBe(0);
  expect(evalField("coal")).toBe(COALESCE_FALLBACK);
});

const RICH_EXPRESSIONS_TS = `import { callerAction, on, port, program, reduce, stop } from "@seatd/program";
const Updated = port("Updated", {});
const probe = callerAction("probe", {});
export default program({
  name: "rich-expressions",
  effects: { probe: { caller: true, input: {}, outcomes: { Updated: {} } } },
  initial: {
    quotient: 0, remainder: 0, negated: -1, unaryPlus: 0,
    optionalSlug: "", optionalCell: "", optionalLen: 0, optionalTrim: "",
    mergedMap: { "seed/base:0": 1 }, spreadList: ["init"],
    slicedText: "", slicedList: [""], joinedParts: "",
    hasPrefix: false, hasSuffix: false, replacedOnce: "", replacedAll: "", transformed: [""],
  },
  reducers: [
    reduce(Updated, (state, event) => {
      const tokens = event.rawPath.split("/");
      const positives = event.numbers.filter((num: number) => num > -1);
      const labels = positives.map((num: number, idx: number) => \`#\${idx}:\${+num * 2}\`);
      return {
        quotient: event.numerator / event.divisor,
        remainder: event.numerator % event.divisor,
        negated: -event.numerator + -5,
        unaryPlus: +event.divisor + +3,
        optionalSlug: event.profile?.team?.slug ?? "unassigned",
        optionalCell: event.rows?.[1]?.title ?? "none",
        optionalLen: event.optionalList?.length ?? -1,
        optionalTrim: event.optionalNote?.trim() ?? "blank",
        mergedMap: {
          ...state.mergedMap,
          "static/route:1": 10,
          [\`\${event.ns}/\${event.name}:\${event.port}\`]: event.score,
        },
        spreadList: ["first", ...tokens, "mid", ...state.spreadList, "last"],
        slicedText: event.rawPath.slice(0, 4),
        slicedList: tokens.slice(-2),
        joinedParts: tokens.join("::"),
        hasPrefix: event.rawPath.startsWith("org/"),
        hasSuffix: event.rawPath.endsWith(":v2"),
        replacedOnce: event.note.replace("old", "new"),
        replacedAll: event.note.replaceAll("old", "new"),
        transformed: labels,
      };
    }),
  ],
  rules: [
    on({ when: "program.started", requests: [probe] }, () => probe({})),
    on({ when: Updated, stops: ["success"] }, () => stop("success")),
  ],
});`;

const RICH_SAMPLE_EVENT: Readonly<Record<string, StateValue>> = {
  numerator: 17,
  divisor: 5,
  rawPath: "org/seatd/core:v2",
  note: "old-and-old",
  ns: "bench",
  name: "suite",
  port: 8080,
  score: 95,
  numbers: [NEGATIVE_SAMPLE, 0, POSITIVE_SAMPLE],
  profile: null,
  rows: [{ title: "zero" }, { title: "second-row" }],
  optionalList: null,
  optionalNote: null,
};

const EXPECTED_RICH_RESULT: Readonly<Record<string, StateValue>> = {
  quotient: 3.4,
  remainder: 2,
  negated: -22,
  unaryPlus: 8,
  optionalSlug: "unassigned",
  optionalCell: "second-row",
  optionalLen: -1,
  optionalTrim: "blank",
  mergedMap: { "seed/base:0": 1, "static/route:1": 10, "bench/suite:8080": 95 },
  spreadList: ["first", "org", "seatd", "core:v2", "mid", "init", "last"],
  slicedText: "org/",
  slicedList: ["seatd", "core:v2"],
  joinedParts: "org::seatd::core:v2",
  hasPrefix: true,
  hasSuffix: true,
  replacedOnce: "new-and-old",
  replacedAll: "new-and-new",
  transformed: ["#0:0", "#1:8"],
};

function requireComputeExpr(compute: Readonly<Record<string, Expr>>, key: string): Expr {
  const pair = Object.entries(compute).find(([entryKey]) => entryKey === key);
  if (pair === undefined) {
    throw new Error(`Expected compute expression for ${key}`);
  }
  return pair[1];
}

test("arithmetic /, %, unary -/+, optional chaining, spreads, string/array ops, and dictionary keys evaluate and reject divide-by-zero and prototype pollution", async () => {
  const plan = await withTree({ "rich.ts": RICH_EXPRESSIONS_TS }, (tree: string) =>
    buildProgram(`${tree}/rich.ts`),
  );
  const compute = plan.reducers?.Updated?.compute;
  if (!compute) {
    throw new Error("Expected Updated compute map");
  }
  const priorState = { mergedMap: { "seed/base:0": 1 }, spreadList: ["init"] };
  const evaluated = Object.fromEntries(
    Object.entries(compute).map(([key, fieldExpr]) => [
      key,
      evalExpr(fieldExpr, { state: priorState, event: RICH_SAMPLE_EVENT }),
    ]),
  );
  expect(evaluated).toEqual(EXPECTED_RICH_RESULT);

  const quotientExpr = requireComputeExpr(compute, "quotient");
  const remainderExpr = requireComputeExpr(compute, "remainder");
  const zeroEvent = { ...RICH_SAMPLE_EVENT, divisor: 0 };
  expect(() => evalExpr(quotientExpr, { state: priorState, event: zeroEvent })).toThrow(
    "Division by zero in div",
  );
  expect(() => evalExpr(remainderExpr, { state: priorState, event: zeroEvent })).toThrow(
    "Division by zero in mod",
  );
  expect(isStateValue({ "org/repo:1": VALID_MAP_SCORE })).toBe(true);
  expect(isStateValue(JSON.parse('{"__proto__": {"polluted": true}}'))).toBe(false);
  expect(isStateValue({ constructor: 1 })).toBe(false);
  expect(() =>
    evalExpr(
      { op: "entry", key: { op: "lit", value: "__proto__" }, value: { op: "lit", value: 1 } },
      { state: {}, event: {} },
    ),
  ).toThrow("Invalid object key");
});
