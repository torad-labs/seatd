import { expect, test } from "bun:test";
import { expr } from "@seatd/program/expr";
import { cap, on, program } from "@seatd/program/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { MULTI_POLICY_PEER } from "./_multi-policy-peer.ts";
import { cli, isolated, LIMIT_MS } from "./_program-session.ts";

const TIMEOUT_MS = 30_000;
const OVERSIZED_NOTES_LENGTH = 3000;
const EXPECTED_TRUNCATED_PREFIX = 256;
const NEGATIVE_DELTA = -4;

interface StopScenario {
  readonly runId: string;
  readonly disposition: "success" | "failure";
  readonly label: string;
  readonly returnedPayload: Readonly<Record<string, string | number>>;
  readonly expectedReturned: Readonly<Record<string, string | number>>;
}

const INSPECT_STOP_SCENARIOS: readonly StopScenario[] = [
  {
    runId: "stop-gate-refused",
    disposition: "failure",
    label: "gate-refused",
    returnedPayload: { gate: "eval-holdout", delta: NEGATIVE_DELTA },
    expectedReturned: { gate: "eval-holdout", delta: NEGATIVE_DELTA },
  },
  {
    runId: "stop-loss",
    disposition: "failure",
    label: "loss",
    returnedPayload: { trial: 2, score: 0 },
    expectedReturned: { trial: 2, score: 0 },
  },
  {
    runId: "stop-rollover",
    disposition: "success",
    label: "rollover",
    returnedPayload: { generation: 2, nextCheckpoint: "ckpt-gen-2" },
    expectedReturned: { generation: 2, nextCheckpoint: "ckpt-gen-2" },
  },
  {
    runId: "stop-success",
    disposition: "success",
    label: "success",
    returnedPayload: { notes: "x".repeat(OVERSIZED_NOTES_LENGTH), generation: 1 },
    expectedReturned: {
      generation: 1,
      notes: `${"x".repeat(EXPECTED_TRUNCATED_PREFIX)}…`,
    },
  },
];

function buildLabeledStopPlan(home: string, scenario: StopScenario): ProgramPlan {
  const worker = cap.program("worker", {
    cmd: [process.execPath, MULTI_POLICY_PEER, "grader"],
    cwd: home,
    io: "jsonl",
    actions: {
      probe: {
        input: { subject: "string" },
        outcomes: {
          graded: {
            subject: "string",
            code: "string",
            suite: "string",
            inputTokens: "number",
            outputTokens: "number",
          },
        },
      },
    },
  });
  const evidenceExpr = expr.object(
    Object.fromEntries(
      Object.entries(scenario.returnedPayload).map(([key, scalar]) => [key, expr.lit(scalar)]),
    ),
  );
  return compileProgram(
    program({
      name: scenario.runId,
      caps: [worker],
      limit: 2,
      timeoutMs: TIMEOUT_MS,
      initial: { target: "unit", isPass: scenario.disposition === "success" },
      rules: [
        on({ id: "startProbe", when: "program.started" }, ({ request }) =>
          request("worker.probe", { subject: "target" }),
        ),
        on({ id: "finishWithLabel", when: "graded" }, ({ match, stop }) =>
          match([
            {
              guard: expr.eq(expr.state("isPass"), expr.lit(true)),
              intent: { ...stop("success", evidenceExpr), label: scenario.label },
            },
            { intent: { ...stop("failure", evidenceExpr), label: scenario.label } },
          ]),
        ),
      ],
    }),
  );
}

test(
  "seatd inspect exposes terminalLabel and returned summary alongside disposition for domain stops and rollovers",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;

    for (const scenario of INSPECT_STOP_SCENARIOS) {
      const plan = buildLabeledStopPlan(home, scenario);
      const planPath = `${home}/${scenario.runId}.json`;
      await Bun.write(planPath, JSON.stringify(plan));
      const runResult = await cli(daemon.place, "run", planPath, "subject-1", "--id", scenario.runId);
      expect(runResult).toMatchObject({ cut: { phase: "closed", disposition: scenario.disposition } });

      const inspected = await cli(daemon.place, "inspect", scenario.runId);
      expect(inspected).toMatchObject({
        id: scenario.runId,
        phase: "closed",
        disposition: scenario.disposition,
        terminalLabel: scenario.label,
        returned: scenario.expectedReturned,
      });
    }
  },
  LIMIT_MS,
);
