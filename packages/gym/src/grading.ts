import { expr } from "@seatd/program/expr";
import { type Expr, type Port, port, type Shape, type SpecMonitor, spec } from "@seatd/program/program";
import { sameShape } from "@seatd/program/schema-match";
import type { Handle, Rule } from "./binding.ts";

interface GradingSuite {
  readonly examiner: Handle;
  readonly verified: Port;
  readonly missing: Port;
}

interface Grade {
  readonly evidence: string;
  readonly reward: number;
  readonly end: "terminated" | "truncated";
}

const gradeShape = { evidence: "string", reward: "number", end: "string" } as const;
const failureShape = { reason: "string" } as const;

function project(shape: Shape): Record<string, Expr> {
  return Object.fromEntries(Object.keys(shape).map((field) => [field, expr.event(field)]));
}

const settled = expr.and(
  expr.eq(expr.event("cleaned"), expr.lit(true)),
  expr.gt(expr.len(expr.event("evidence")), expr.lit(0)),
  expr.or(
    expr.eq(expr.event("end"), expr.lit("terminated")),
    expr.eq(expr.event("end"), expr.lit("truncated")),
  ),
);

interface Assessment {
  readonly graded: Port<Grade>;
  readonly incomplete: Port<{ reason: string }>;
  readonly rules: Rule[];
  readonly monitor: SpecMonitor;
}

function checkSuite(result: Port, suite: GradingSuite): void {
  const { examiner, verified, missing } = suite;
  const operations: Partial<typeof examiner.operations> = examiner.operations;
  const { grade } = operations;
  if (grade === undefined) {
    throw new Error("Independent grader requires a grade operation");
  }
  const outcomes: Partial<typeof grade.outcomes> = grade.outcomes;
  const good = outcomes[verified.name];
  const bad = outcomes[missing.name];
  const verifiedShape: Shape = {
    ...gradeShape,
    cleaned: "boolean",
    ...(Object.hasOwn(verified.schema, "goalAlreadyMet") && { goalAlreadyMet: "boolean" as const }),
  };
  if (
    good === undefined ||
    bad === undefined ||
    !sameShape(grade.input, result.schema) ||
    !sameShape(good, verifiedShape) ||
    !sameShape(bad, failureShape)
  ) {
    throw new Error(
      "Independent grader requires a matching result, verified grade and missing proof outcome",
    );
  }
}

function grading(name: string, open: Port, result: Port, suite: GradingSuite): Assessment {
  checkSuite(result, suite);
  const { examiner, verified, missing } = suite;
  let usable = settled;
  if (Object.hasOwn(verified.schema, "goalAlreadyMet")) {
    usable = expr.and(settled, expr.eq(expr.event("goalAlreadyMet"), expr.lit(false)));
  }
  const graded = port<Grade>(`${name}.graded`, gradeShape);
  const incomplete = port<{ reason: string }>(`${name}.incomplete`, failureShape);
  const action = `${examiner.id}.grade`;
  const rules: Rule[] = [
    {
      id: `${name}.check`,
      when: result.name,
      requests: [action],
      intent: { kind: "request", action, cap: examiner.id, reads: {}, payload: project(result.schema) },
    },
    {
      id: `${name}.verify`,
      when: verified.name,
      emits: [graded.name, incomplete.name],
      ports: { [graded.name]: gradeShape, [incomplete.name]: failureShape },
      intent: {
        kind: "match",
        branches: [
          { guard: usable, intent: { kind: "emit", port: graded.name, payload: project(gradeShape) } },
          {
            intent: {
              kind: "emit",
              port: incomplete.name,
              payload: { reason: expr.lit("Unverified cleanup, end or evidence") },
            },
          },
        ],
      },
    },
    {
      id: `${name}.missing`,
      when: missing.name,
      emits: [incomplete.name],
      ports: { [incomplete.name]: failureShape },
      intent: { kind: "emit", port: incomplete.name, payload: project(failureShape) },
    },
  ];
  const monitor = gradeMonitor(name, open, result, { verified, missing, incomplete, usable });
  return { rules, monitor, graded, incomplete };
}

function gradeMonitor(
  name: string,
  open: Port,
  result: Port,
  ports: { verified: Port; missing: Port; incomplete: Port; usable: Expr },
): SpecMonitor {
  const { verified, missing, incomplete, usable } = ports;
  return spec(`${name}.examiner`, {
    observes: [open.name, result.name, verified.name, missing.name, incomplete.name],
    initial: "idle",
    isSealed: true,
    successStates: ["accepted"],
    // Completion and eligibility are independent: a loss still certifies the
    // episode. Only the examiner receipt can update this private predicate.
    state: { batchSuccess: null },
    states: {
      idle: { kind: "cold", on: { [open.name]: "playing" } },
      playing: { kind: "hot", on: { [result.name]: "checking", [incomplete.name]: "invalid" } },
      checking: {
        kind: "hot",
        on: {
          [verified.name]: [
            {
              to: "accepted",
              guard: usable,
              patch: { batchSuccess: expr.eq(expr.event("reward"), expr.lit(1)) },
            },
            { to: "invalid" },
          ],
          [missing.name]: "invalid",
        },
      },
      accepted: { kind: "cold", on: { [open.name]: "playing" } },
      invalid: { kind: "cold" },
    },
  });
}

export type { Assessment, GradingSuite };
export { grading, project };
