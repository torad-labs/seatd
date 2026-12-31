import { on, program, scope, spec } from "@seatd/program";
import { type CheckObjective, compileProgram, type ProgramPlan, verifyBatch } from "@seatd/program/reactions";
import { buildEchoChild } from "./_organism-fixtures.ts";

const TIMEOUT_MS = 35_000;
const CHILD_TIMEOUT_MS = 18_000;
const GRANDCHILD_TIMEOUT_MS = 10_000;
const RESERVE_MS = 300;
const NESTED_LIMIT = 6;
const FOUR_LIMIT = 4;

function buildMidSlot(
  home: string,
  peerPath: string,
): {
  readonly echoCap: ReturnType<typeof buildEchoChild>["echoCap"];
  readonly objective: CheckObjective;
  readonly plan: ProgramPlan;
} {
  const grand = buildEchoChild(home, peerPath, GRANDCHILD_TIMEOUT_MS);
  const objective: CheckObjective = {
    caps: [grand.echoCap.declaration],
    action: "grandChild",
    timeoutMs: CHILD_TIMEOUT_MS,
    contract: spec({
      scope: "mid-batch-slot",
      limit: 2,
      proof: "grandDone",
      effects: {
        grandChild: {
          input: { proposal: "string", subject: "string" },
          outcomes: { grandDone: { child: "string", seen: "string" }, grandRefused: { reason: "string" } },
        },
      },
    }),
    extension: {
      maxChildren: 2,
      maxDepth: 1,
      maxActions: 2,
      maxProposals: 2,
      ports: [{ id: "grandChild", child: grand.objective, actions: ["echo.run"], reserveMs: RESERVE_MS }],
    },
  };
  const plan = compileProgram(
    program({
      name: "mid-batch-slot",
      caps: [grand.echoCap],
      initial: {},
      reducers: [],
      rules: [
        on({ id: "spawn-grand", when: "program.started", attaches: ["grandChild"] }, ({ attach }) =>
          attach(
            "grandChild",
            {},
            {
              payload: {
                proposal: { op: "lit", value: JSON.stringify(grand.plan) },
                subject: { op: "lit", value: "hold:grandchild" },
              },
            },
          ),
        ),
        on({ id: "mid-ok", when: "grandDone" }, ({ stop }) => stop("success")),
        on({ id: "mid-fail", when: "grandRefused" }, ({ stop }) => stop("failure")),
      ],
    }),
    objective,
  );
  return { echoCap: grand.echoCap, objective, plan };
}

function buildNestedBatchParent(home: string, peerPath: string): ProgramPlan {
  const mid = buildMidSlot(home, peerPath);
  const nestedBatch = verifyBatch(mid.plan, {
    version: 1,
    slots: [{ id: "slot-0", subject: "slot-0" }],
    capacity: 1,
    maxActions: 2,
    completion: {},
  });
  return compileProgram(
    program({
      name: "nested-batch-parent",
      caps: [mid.echoCap],
      initial: {},
      reducers: [],
      rules: [
        on({ id: "launch", when: "program.started", attaches: ["nestedBatch"] }, ({ attach }) =>
          attach(
            "nestedBatch",
            {},
            {
              payload: {
                proposal: { op: "lit", value: JSON.stringify(mid.plan) },
                batch: { op: "lit", value: JSON.stringify(nestedBatch) },
              },
            },
          ),
        ),
        on({ id: "done", when: "batchDone" }, ({ stop }) => stop("success")),
        on({ id: "fail", when: "batchRefused" }, ({ stop }) => stop("failure")),
      ],
    }),
    {
      caps: [mid.echoCap.declaration],
      action: "nestedBatch",
      timeoutMs: TIMEOUT_MS,
      contract: spec({
        scope: "nested-batch-parent",
        limit: FOUR_LIMIT,
        proof: "batchDone",
        effects: {
          nestedBatch: {
            input: { proposal: "string", batch: "string" },
            outcomes: {
              batchDone: { child: "string", batchStatus: "string" },
              batchRefused: { reason: "string" },
            },
          },
        },
      }),
      extension: {
        maxChildren: NESTED_LIMIT,
        maxDepth: 2,
        maxActions: NESTED_LIMIT,
        maxProposals: NESTED_LIMIT,
        ports: [
          {
            id: "nestedBatch",
            child: mid.objective,
            actions: ["echo.run", "grandChild"],
            reserveMs: RESERVE_MS,
          },
        ],
      },
    },
  );
}

function keyedReplaceObjective(grand: ReturnType<typeof buildEchoChild>, withWake = false): CheckObjective {
  return {
    caps: [grand.echoCap.declaration],
    action: "slowChild",
    timeoutMs: TIMEOUT_MS,
    contract: spec({
      scope: "keyed-replace-parent",
      limit: FOUR_LIMIT,
      proof: "done",
      emits: { frontierUpdated: { frontierId: "string" } },
      ...(withWake && { awakeables: { waitKeyed: { cmd: "string" } } }),
      effects: {
        slowChild: {
          input: { proposal: "string", subject: "string" },
          outcomes: { childDone: { child: "string", seen: "string" }, childRefused: { reason: "string" } },
        },
        "echo.run": {
          cap: "echo",
          input: { subject: "string" },
          outcomes: { done: { seen: "string" }, failed: {} },
        },
      },
    }),
    extension: {
      maxChildren: 2,
      maxDepth: 1,
      maxActions: 2,
      maxProposals: 2,
      ports: [{ id: "slowChild", child: grand.objective, actions: ["echo.run"], reserveMs: RESERVE_MS }],
    },
  };
}

function buildKeyedReplaceParent(home: string, peerPath: string): ProgramPlan {
  const grand = buildEchoChild(home, peerPath, GRANDCHILD_TIMEOUT_MS);
  const keyedScope = scope.keyed("frontier", {
    keyField: "frontierId",
    policy: "replace-by-key",
    events: ["frontierUpdated"],
  });
  return compileProgram(
    program({
      name: "keyed-replace-parent",
      caps: [grand.echoCap],
      scopes: [keyedScope],
      emits: { frontierUpdated: { frontierId: "string" } },
      awakeables: { waitKeyed: { cmd: "string" } },
      initial: { phase: "init", childSeen: "", keyedSeen: "" },
      reducers: [
        { id: "rec-child", when: "childDone", patch: { childSeen: "seen" } },
        { id: "rec-echo", when: "done", patch: { keyedSeen: "seen" } },
      ],
      rules: [
        on({ id: "start-slow", when: "program.started", attaches: ["slowChild"] }, ({ attach }) =>
          attach(
            "slowChild",
            {},
            {
              payload: {
                proposal: { op: "lit", value: JSON.stringify(grand.plan) },
                subject: { op: "lit", value: `gate:${home}/release-initial-child` },
              },
            },
          ),
        ),
        on({ id: "on-child", when: "childDone" }, ({ awakeable, stop }) =>
          awakeable("waitKeyed", { deadlineMs: TIMEOUT_MS, onExpire: stop("failure") }),
        ),
        on({ id: "on-wake", when: "waitKeyed" }, ({ stop }) => stop("failure")),
        on({ id: "on-frontier", when: "frontierUpdated" }, ({ request }) =>
          request("echo.run", {}, { payload: { subject: { op: "event", path: ["frontierId"] } } }),
        ),
        on({ id: "on-echo", when: "done" }, ({ stop }) => stop("success")),
        on({ id: "on-echo-fail", when: "failed" }, ({ stop }) => stop("failure")),
        on({ id: "on-refused", when: "childRefused" }, ({ stop }) => stop("failure")),
      ],
    }),
    keyedReplaceObjective(grand, true),
  );
}

function buildKeyedKeyToKeyReplaceParent(home: string, peerPath: string): ProgramPlan {
  const grand = buildEchoChild(home, peerPath, GRANDCHILD_TIMEOUT_MS);
  const keyedScope = scope.keyed("frontier", {
    keyField: "frontierId",
    policy: "replace-by-key",
    events: ["frontierUpdated"],
  });
  return compileProgram(
    program({
      name: "keyed-key-to-key-replace-parent",
      caps: [grand.echoCap],
      scopes: [keyedScope],
      emits: { frontierUpdated: { frontierId: "string" } },
      awakeables: { waitKeyed: { cmd: "string" } },
      initial: { phase: "idle" },
      reducers: [],
      rules: [
        on({ id: "on-start", when: "program.started" }, ({ awakeable, stop }) =>
          awakeable("waitKeyed", { deadlineMs: TIMEOUT_MS, onExpire: stop("failure") }),
        ),
        on({ id: "on-wake", when: "waitKeyed" }, ({ stop }) => stop("failure")),
        on(
          { id: "on-frontier", when: "frontierUpdated", attaches: ["slowChild"] },
          ({ attach, match, request }) =>
            match([
              {
                guard: {
                  op: "eq",
                  left: { op: "event", path: ["frontierId"] },
                  right: { op: "lit", value: "epoch-1" },
                },
                intent: attach(
                  "slowChild",
                  {},
                  {
                    payload: {
                      proposal: { op: "lit", value: JSON.stringify(grand.plan) },
                      subject: { op: "lit", value: "hold:epoch-1" },
                    },
                  },
                ),
              },
              {
                intent: request(
                  "echo.run",
                  {},
                  { payload: { subject: { op: "lit", value: "fast:epoch-2" } } },
                ),
              },
            ]),
        ),
        on({ id: "on-echo", when: "done" }, ({ stop }) => stop("success")),
        on({ id: "on-echo-fail", when: "failed" }, ({ stop }) => stop("failure")),
        on({ id: "on-child", when: "childDone" }, ({ stop }) => stop("failure")),
        on({ id: "on-refused", when: "childRefused" }, ({ stop }) => stop("failure")),
      ],
    }),
    keyedReplaceObjective(grand, true),
  );
}

export { buildKeyedKeyToKeyReplaceParent, buildKeyedReplaceParent, buildNestedBatchParent };
