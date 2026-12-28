import { expect, test } from "bun:test";
import { cap, on, program, reduce, scope, spec } from "@seatd/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import { cli, isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const TIMEOUT_MS = 25_000;
const AWAKE_MS = 20_000;
const TOKEN_WAIT_MS = 10_000;
const POLL_MS = 25;
const TWO_REQUESTS = 2;
const SUBMIT_EFFECT = {
  cap: "launcher",
  input: { tokenOut: "string", reply: "string" },
  outcomes: { submitted: {} },
} as const;

async function waitClosed(daemon: PlainDaemon, runId: string): Promise<Awaited<ReturnType<typeof snapshot>>> {
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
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
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`Timed out waiting for ${runId} to close`);
}

async function createLauncherCap(home: string): Promise<ReturnType<typeof cap.program>> {
  const peerScript = `${home}/wake-peer.js`;
  await Bun.write(
    peerScript,
    [
      "for await (const line of console) {",
      "  if (!line.trim()) continue;",
      "  const msg = JSON.parse(line);",
      "  const args = msg.arguments ?? {};",
      "  if (args.tokenOut && args.reply) { await Bun.write(args.tokenOut, String(args.reply)); }",
      "  await Bun.stdout.write(JSON.stringify({ id: msg.id, outcome: 'submitted', fields: {} }) + '\\n');",
      "}",
    ].join("\n"),
  );
  return cap.program("launcher", {
    cmd: [process.execPath, peerScript],
    cwd: home,
    io: "jsonl",
    actions: { submit: { input: { tokenOut: "string", reply: "string" }, outcomes: { submitted: {} } } },
  });
}

function buildAwakePlan(launcher: ReturnType<typeof cap.program>, tokenFile: string): ProgramPlan {
  return compileProgram(
    program({
      name: "cli-awake-test",
      caps: [launcher],
      initial: { checkpoint: "" },
      reducers: [reduce({ id: "save-ckpt", when: "train.done" }, { checkpoint: "checkpoint" })],
      rules: [
        on(
          { id: "start", when: "program.started", wakes: ["train.done"], stops: ["failure"] },
          ({ request, awakeable, stop }) => ({
            ...request("launcher.submit", {}, { payload: { tokenOut: { op: "lit", value: tokenFile } } }),
            reply: {
              field: "reply",
              accepted: "submitted",
              wake: awakeable("train.done", { deadlineMs: AWAKE_MS, onExpire: stop("failure") }),
            },
          }),
        ),
        on({ id: "finish", when: "train.done" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps: [launcher.declaration],
      action: "launcher.submit",
      timeoutMs: TIMEOUT_MS,
      contract: spec({
        scope: "awake-cli",
        limit: TWO_REQUESTS,
        proof: "train.done",
        awakeables: { "train.done": { checkpoint: "string" } },
        effects: { "launcher.submit": SUBMIT_EFFECT },
      }),
    },
  );
}

function buildKeyedPlan(launcher: ReturnType<typeof cap.program>): ProgramPlan {
  return compileProgram(
    program({
      name: "cli-keyed-test",
      caps: [launcher],
      scopes: [
        scope.keyed("mlflow", { keyField: "runKey", policy: "reject-duplicate", events: ["mlflow.done"] }),
      ],
      initial: { runKey: "" },
      reducers: [reduce({ id: "save-mlflow", when: "mlflow.done" }, { runKey: "runKey" })],
      rules: [
        on(
          { id: "hold", when: "program.started", wakes: ["hold.open"], stops: ["failure"] },
          ({ awakeable, stop }) =>
            awakeable("hold.open", { deadlineMs: AWAKE_MS, onExpire: stop("failure") }),
        ),
        on({ id: "expired", when: "hold.open" }, ({ stop }) => stop("failure")),
        on({ id: "on-mlflow", when: "mlflow.done" }, ({ request }) =>
          request(
            "launcher.submit",
            {},
            { payload: { tokenOut: { op: "lit", value: "" }, reply: { op: "lit", value: "" } } },
          ),
        ),
        on({ id: "done", when: "submitted" }, ({ stop }) => stop("success")),
      ],
    }),
    {
      caps: [launcher.declaration],
      action: "launcher.submit",
      timeoutMs: TIMEOUT_MS,
      contract: spec({
        scope: "keyed-cli",
        limit: TWO_REQUESTS,
        proof: "submitted",
        emits: { "mlflow.done": { runKey: "string" } },
        awakeables: { "hold.open": {} },
        effects: { "launcher.submit": SUBMIT_EFFECT },
      }),
    },
  );
}

test(
  "seatd awake and seatd keyed wake waiting programs from CLI with idempotent redelivery",
  async () => {
    await using resources = new AsyncDisposableStack();
    const { daemon } = await isolated(resources);
    const { home } = daemon.place;
    const { programs } = daemon.host;

    const launcher = await createLauncherCap(home);
    const tokenFile = `${home}/callback.tok`;
    const awakePlan = buildAwakePlan(launcher, tokenFile);
    const keyedPlan = buildKeyedPlan(launcher);

    await programs.run({ id: "awake-cli-run", plan: JSON.parse(JSON.stringify(awakePlan)), subject: "s1" });
    const tokenDeadline = Date.now() + TOKEN_WAIT_MS;
    while (!(await Bun.file(tokenFile).exists()) && Date.now() < tokenDeadline) {
      await Bun.sleep(POLL_MS);
    }
    const token = (await Bun.file(tokenFile).text()).trim();
    const awakePayload = JSON.stringify({ checkpoint: "step-800" });
    await cli(daemon.place, "awake", "awake-cli-run", token, awakePayload);
    await cli(daemon.place, "awake", "awake-cli-run", token, awakePayload);
    const settledAwake = await waitClosed(daemon, "awake-cli-run");
    expect(settledAwake.cut.disposition).toBe("success");
    expect(settledAwake.cut.values?.checkpoint).toBe("step-800");

    await programs.run({ id: "keyed-cli-run", plan: JSON.parse(JSON.stringify(keyedPlan)), subject: "s2" });
    await cli(
      daemon.place,
      "keyed",
      "keyed-cli-run",
      "mlflow",
      "r1",
      "mlflow.done",
      JSON.stringify({ runKey: "r1" }),
      "--event-id",
      "e1",
    );
    const settledKeyed = await waitClosed(daemon, "keyed-cli-run");
    expect(settledKeyed.cut.disposition).toBe("success");
    expect(settledKeyed.cut.values?.runKey).toBe("r1");
  },
  LIMIT_MS,
);
