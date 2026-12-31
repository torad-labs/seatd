import { cap } from "@seatd/program/capabilities";
import { expr } from "@seatd/program/expr";
import { on, program } from "@seatd/program/program";
import {
  type ClusterSpec,
  compileProgram,
  deriveObjective,
  type ProgramPlan,
} from "@seatd/program/reactions";

const BACKOFF_MS = 50;
const SHORT_BACKOFF_MS = 10;
const REPLY_DEADLINE_MS = 5000;
const RUN_TIMEOUT_MS = 10_000;
const SHORT_RUN_TIMEOUT_MS = 40;
const CLEANUP_MS = 500;
const SHORT_CLEANUP_MS = 100;
const MAX_RETRY_ATTEMPTS = 3;
const RUN_LIMIT = 4;

function buildReplyRetryPlan(): ProgramPlan {
  const worker = cap.program("worker", {
    cmd: ["/bin/echo"],
    cwd: "/tmp",
    io: "jsonl",
    actions: {
      submit: {
        input: { callbackToken: "string" },
        outcomes: { accepted: {}, busy: { reason: "string" }, rejected: {} },
        retry: { maxAttempts: MAX_RETRY_ATTEMPTS, backoffMs: BACKOFF_MS, retryOutcomes: ["busy"] },
      },
    },
  });
  const source = program({
    name: "reply-retry",
    caps: [worker],
    awakeables: { jobFinished: { isOk: "boolean" } },
    limit: RUN_LIMIT,
    timeoutMs: RUN_TIMEOUT_MS,
    rules: [
      {
        id: "start",
        when: "program.started",
        requests: ["worker.submit"],
        wakes: ["jobFinished"],
        stops: ["failure"],
        intent: {
          kind: "request",
          action: "worker.submit",
          reads: {},
          reply: {
            field: "callbackToken",
            accepted: "accepted",
            wake: {
              kind: "awakeable",
              port: "jobFinished",
              deadlineMs: REPLY_DEADLINE_MS,
              onExpire: { kind: "stop", disposition: "failure" },
            },
          },
        },
      },
      on({ id: "on-busy", when: "busy", stops: ["failure"] }, ({ stop }) => stop("failure")),
      on({ id: "on-rejected", when: "rejected", stops: ["failure"] }, ({ stop }) => stop("failure")),
      on({ id: "on-finished", when: "jobFinished", stops: ["success"] }, ({ stop }) => stop("success")),
    ],
  });
  return compileProgram(source, deriveObjective(source));
}

function buildClusterCappedRetryPlan(timeoutMs: number): ProgramPlan {
  const tool = cap.endpoint("tool", {
    kind: "pipe-tool",
    mode: "exclusive",
    endpoint: {
      template: {
        id: "tool",
        workspace: "isolated",
        cwd: "/tmp",
        argv: ["tool"],
        adapter: "jsonl",
        io: "jsonl",
      },
      actions: ["probe"],
      catalog: { adapter: "seatd:jsonl", revision: "1" },
      cleanupMs: CLEANUP_MS,
    },
  });
  const clusters: ClusterSpec[] = [
    {
      name: "tight",
      caps: ["tool"],
      drainOrder: ["tool"],
      wires: [],
      budget: { maxActions: 1, timeoutMs },
    },
  ];
  return compileProgram(
    program({
      name: "cluster-retry-bound",
      caps: [tool],
      clusters,
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("tool.probe", {})),
        on({ id: "handled-transient", when: "transient", stops: ["failure"] }, ({ stop }) => stop("failure")),
        on({ id: "ok", when: "passed", stops: ["success"] }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps: [tool],
      clusters,
      timeoutMs,
      action: "tool.probe",
      contract: {
        scope: "cluster-retry-bound",
        limit: RUN_LIMIT,
        proof: "passed",
        effects: {
          "tool.probe": {
            cap: "tool",
            input: {},
            outcomes: { passed: {}, transient: {} },
            retry: { maxAttempts: MAX_RETRY_ATTEMPTS, backoffMs: BACKOFF_MS, retryOutcomes: ["transient"] },
          },
        },
      },
    },
  );
}

function buildShortDeadlineRetryPlan(): ProgramPlan {
  return compileProgram(
    program({
      name: "deadline-retry",
      rules: [
        on({ id: "begin", when: "program.started" }, ({ request }) => request("probe", {})),
        on({ id: "err", when: "transient", stops: ["failure"] }, ({ stop }) => stop("failure")),
        on({ id: "ok", when: "passed", stops: ["success"] }, ({ stop }) => stop("success")),
      ],
    }),
    {
      timeoutMs: SHORT_RUN_TIMEOUT_MS,
      action: "probe",
      endpoint: {
        template: {
          id: "probe",
          workspace: "isolated",
          cwd: "/tmp",
          argv: ["probe"],
          adapter: "jsonl",
          io: "jsonl",
        },
        actions: ["probe"],
        catalog: { adapter: "seatd:jsonl", revision: "1" },
        cleanupMs: SHORT_CLEANUP_MS,
      },
      contract: {
        scope: "deadline-retry",
        limit: RUN_LIMIT,
        proof: "passed",
        effects: {
          probe: {
            input: {},
            outcomes: { passed: {}, transient: {} },
            retry: {
              maxAttempts: MAX_RETRY_ATTEMPTS,
              backoffMs: SHORT_BACKOFF_MS,
              retryOutcomes: ["transient"],
            },
          },
        },
      },
    },
  );
}

function buildConditionalRetryPlan(): ProgramPlan {
  const worker = cap.program("worker", {
    cmd: ["/bin/echo"],
    cwd: "/tmp",
    io: "jsonl",
    actions: {
      evaluate: {
        input: {},
        outcomes: {
          passed: {},
          failed: { disposition: "string" },
        },
        retry: {
          maxAttempts: MAX_RETRY_ATTEMPTS,
          backoffMs: BACKOFF_MS,
          retryOutcomes: ["failed"],
          when: expr.eq(expr.event("disposition"), expr.lit("retry")),
        },
      },
    },
  });
  const source = program({
    name: "conditional-retry",
    caps: [worker],
    limit: RUN_LIMIT,
    timeoutMs: RUN_TIMEOUT_MS,
    rules: [
      on({ id: "start", when: "program.started" }, ({ request }) => request("worker.evaluate", {})),
      on({ id: "on-passed", when: "passed", stops: ["success"] }, ({ stop }) => stop("success")),
      on({ id: "on-failed", when: "failed", stops: ["failure"] }, ({ stop }) => stop("failure")),
    ],
  });
  return compileProgram(source, deriveObjective(source));
}

export {
  BACKOFF_MS,
  buildClusterCappedRetryPlan,
  buildConditionalRetryPlan,
  buildReplyRetryPlan,
  buildShortDeadlineRetryPlan,
  RUN_TIMEOUT_MS,
  SHORT_BACKOFF_MS,
  SHORT_RUN_TIMEOUT_MS,
};
