import { cap, on, program, reduce, spec } from "@seatd/program";
import { type CheckObjective, compileProgram, type ProgramPlan, verifyBatch } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { snapshot } from "./_program-session.ts";

const TIMEOUT_MS = 30_000;
const CHILD_TIMEOUT_MS = 12_000;
const RESERVE_MS = 300;
const POLL_MS = 25;
const RACE_SLOTS = 3;
const RACE_CAPACITY = 2;
const EXTENSION_LIMIT = 8;
const MAX_WINNING_SLOTS = 256;

async function waitFor<T>(check: () => Promise<T | undefined> | T | undefined, label: string): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitClosed(daemon: PlainDaemon, runId: string): Promise<Awaited<ReturnType<typeof snapshot>>> {
  return await waitFor(async () => {
    const snap = await snapshot(daemon, runId);
    if (
      snap.endpoint.settled === true &&
      snap.endpoint.isRetiring !== true &&
      snap.cut.phase === "closed" &&
      snap.cut.cleanup !== "pending" &&
      snap.cut.disposition !== "settling"
    ) {
      return snap;
    }
  }, `close:${runId}`);
}

async function writeRacePeer(home: string): Promise<string> {
  const peerPath = `${home}/organism-peer.js`;
  await Bun.write(
    peerPath,
    [
      "const raw = await Bun.stdin.text();",
      "const msg = JSON.parse(raw || '{}');",
      "const subject = String(msg.subject ?? '');",
      "if (subject.startsWith('slow:') || subject.startsWith('hold:')) {",
      "  await Bun.sleep(15_000);",
      "}",
      "await Bun.stdout.write(JSON.stringify({ seen: subject }) + '\\n');",
    ].join("\n"),
  );
  return peerPath;
}

function buildEchoChild(
  home: string,
  peerPath: string,
  timeoutMs: number,
): {
  readonly echoCap: ReturnType<typeof cap.program>;
  readonly objective: CheckObjective;
  readonly plan: ProgramPlan;
} {
  const echoCap = cap.program("echo", {
    cmd: [process.execPath, peerPath],
    cwd: home,
    io: "stdio",
    actions: {
      run: { input: { subject: "string" }, outcomes: { done: { seen: "string" }, failed: {} } },
    },
  });
  const objective: CheckObjective = {
    caps: [echoCap.declaration],
    action: "echo.run",
    timeoutMs,
    contract: spec({
      scope: "echo-child",
      limit: 1,
      proof: "done",
      effects: {
        "echo.run": {
          cap: "echo",
          input: { subject: "string" },
          outcomes: { done: { seen: "string" }, failed: {} },
        },
      },
    }),
  };
  const plan = compileProgram(
    program({
      name: "echo-child",
      caps: [echoCap],
      initial: { seen: "" },
      reducers: [reduce({ id: "rec", when: "done" }, { seen: "seen" })],
      rules: [
        on({ id: "go", when: "program.started" }, ({ request }) =>
          request("echo.run", {}, { payload: { subject: { op: "event", path: ["subject"] } } }),
        ),
        on({ id: "ok", when: "done" }, ({ stop }) => stop("success")),
        on({ id: "bad", when: "failed" }, ({ stop }) => stop("failure")),
      ],
    }),
    objective,
  );
  return { echoCap, objective, plan };
}

function subjectAndRaceObjective(child: ReturnType<typeof buildEchoChild>): CheckObjective {
  return {
    caps: [child.echoCap.declaration],
    action: "singleChild",
    timeoutMs: TIMEOUT_MS,
    contract: spec({
      scope: "subject-and-race-parent",
      limit: EXTENSION_LIMIT,
      proof: "batchDone",
      effects: {
        singleChild: {
          input: { proposal: "string", subject: "string" },
          outcomes: { singleDone: { child: "string", seen: "string" }, singleRefused: { reason: "string" } },
        },
        raceBatch: {
          input: { proposal: "string", batch: "string" },
          outcomes: {
            batchDone: {
              child: "string",
              batchStatus: "string",
              success: "number",
              skipped: "number",
              winningSlots: { kind: "array", element: "string", maxLength: MAX_WINNING_SLOTS },
            },
            batchRefused: { reason: "string" },
          },
        },
      },
    }),
    extension: {
      maxChildren: EXTENSION_LIMIT,
      maxDepth: 1,
      maxActions: EXTENSION_LIMIT,
      maxProposals: EXTENSION_LIMIT,
      ports: [
        { id: "singleChild", child: child.objective, actions: ["echo.run"], reserveMs: RESERVE_MS },
        { id: "raceBatch", child: child.objective, actions: ["echo.run"], reserveMs: RESERVE_MS },
      ],
    },
  };
}

function buildSubjectAndRaceParent(home: string, peerPath: string): ProgramPlan {
  const child = buildEchoChild(home, peerPath, CHILD_TIMEOUT_MS);
  const raceBatch = verifyBatch(child.plan, {
    version: 1,
    slots: [
      { id: "fast-slot", subject: "fast:alpha" },
      { id: "slow-slot", subject: "slow:beta" },
      { id: "queued-slot", subject: "slow:gamma" },
    ],
    capacity: RACE_CAPACITY,
    maxActions: RACE_SLOTS,
    completion: { stopAfterSuccesses: 1, shouldPreemptOnStop: true },
  });
  return compileProgram(
    program({
      name: "subject-and-race-parent",
      caps: [child.echoCap],
      initial: { childSeen: "", batchStatus: "", skipped: 0 },
      reducers: [
        reduce({ id: "rec-single", when: "singleDone" }, { childSeen: "seen" }),
        reduce({ id: "rec-batch", when: "batchDone" }, { batchStatus: "batchStatus", skipped: "skipped" }),
      ],
      rules: [
        on({ id: "spawn-single", when: "program.started", attaches: ["singleChild"] }, ({ attach }) =>
          attach(
            "singleChild",
            {},
            {
              payload: {
                proposal: { op: "lit", value: JSON.stringify(child.plan) },
                subject: { op: "lit", value: "custom-frontier-42" },
              },
            },
          ),
        ),
        on({ id: "spawn-race", when: "singleDone", attaches: ["raceBatch"] }, ({ attach }) =>
          attach(
            "raceBatch",
            {},
            {
              payload: {
                proposal: { op: "lit", value: JSON.stringify(child.plan) },
                batch: { op: "lit", value: JSON.stringify(raceBatch) },
              },
            },
          ),
        ),
        on({ id: "finish", when: "batchDone" }, ({ stop }) => stop("success")),
        on({ id: "fail-single", when: "singleRefused" }, ({ stop }) => stop("failure")),
        on({ id: "fail-batch", when: "batchRefused" }, ({ stop }) => stop("failure")),
      ],
    }),
    subjectAndRaceObjective(child),
  );
}

export { buildEchoChild, buildSubjectAndRaceParent, waitClosed, waitFor, writeRacePeer };
