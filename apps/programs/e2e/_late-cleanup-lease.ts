import { cap, on, program, reduce } from "@seatd/program";
import { expr } from "@seatd/program/expr";
import { compileProgram } from "@seatd/program/reactions";
import { ATTEMPT_LEASES_VERB, readAttemptLeaseReply } from "@seatd/protocol/attempt-leases";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { PlainDaemon } from "../../daemon/e2e/_plain-daemon.ts";
import {
  buildDirectDeferredPlanFile,
  waitForDeferredSettlingStatus,
  writeDirectGatedToolScript,
} from "./_late-cleanup-direct.ts";
import { finished, type Snapshot, snapshot } from "./_program-session.ts";

const TAKEN_TTL_MS = 10_000;
const TAKER_SEAT = "taker";
const TOOL_CLEANUP_MS = 250;
const TWO_TOOL_TIMEOUT_MS = 20_000;
const TWO_TOOL_LIMIT = 3;

interface LeaseVerdict {
  readonly cut: Snapshot["cut"];
  readonly isRetired: boolean | undefined;
  readonly fault: string | undefined;
  /** The fence the run's own lease had. */
  readonly fence: number;
  /** The tool's environment as the daemon holds it at the end. */
  readonly environment: JsonValue | undefined;
}

async function leaseCall(daemon: PlainDaemon, args: JsonObject): Promise<JsonObject> {
  const reply = await daemon.host.call(ATTEMPT_LEASES_VERB, { args, read: readAttemptLeaseReply });
  if (!reply.ok) {
    throw new Error(`the daemon refused ${JSON.stringify(args)}: ${reply.error.reason}`);
  }
  return reply.value;
}

/**
 * A run's tool will not exit, so its cleanup is being retried. Meanwhile its lease is reset, as a
 * first try does whose answer came too late, and with `taken` another run's seat then reserves the
 * freed environment. Only after that may the tool exit, so the retry's release always comes last.
 */
async function retireAfterLeaseChange(daemon: PlainDaemon, change: "reset" | "taken"): Promise<LeaseVerdict> {
  const { home } = daemon.place;
  const gateFile = `${home}/allow-direct-exit`;
  const planPath = await buildDirectDeferredPlanFile(home, gateFile);
  const runId = `lease-${change}`;
  const running = Promise.allSettled([
    daemon.host.programs.run({ id: runId, plan: await Bun.file(planPath).json(), subject: "lease-subject" }),
  ]);
  await waitForDeferredSettlingStatus(daemon, runId);
  const { endpoint } = await snapshot(daemon, runId);
  const held = endpoint.leaseBindings?.tool;
  if (!held) {
    throw new Error("Missing the tool's lease");
  }
  await leaseCall(daemon, { action: "reset", ...held });
  if (change === "taken") {
    const taker = await daemon.host.spawn({ seat: TAKER_SEAT, provider: "sh" });
    if (!taker.ok) {
      throw new Error(`the daemon refused the other run's seat: ${taker.error.reason}`);
    }
    await leaseCall(daemon, {
      action: "reserve",
      seat: TAKER_SEAT,
      runId: crypto.randomUUID(),
      episodeId: crypto.randomUUID(),
      environmentId: held.environmentId,
      ttlMs: TAKEN_TTL_MS,
    });
  }
  await Bun.write(gateFile, "exit");
  await running;
  const snap = await finished(daemon, runId);
  return {
    cut: snap.cut,
    isRetired: snap.endpoint.isRetired,
    fault: snap.endpoint.fault,
    fence: held.fence,
    environment: await environmentOf(daemon, held.environmentId),
  };
}

async function environmentOf(daemon: PlainDaemon, environmentId: string): Promise<JsonValue | undefined> {
  const { environments } = await leaseCall(daemon, { action: "inspect", environmentId });
  if (Array.isArray(environments)) {
    return environments[0];
  }
}

/** Two leased tools: `quick` answers and stops at once; `slow` answers, then will not stop before its gate opens. */
async function twoToolPlan(home: string, gateFile: string): Promise<ReturnType<typeof compileProgram>> {
  const quickScript = `${home}/quick-tool.js`;
  await Bun.write(
    quickScript,
    [
      "for await (const line of console) {",
      "  const msg = JSON.parse(line);",
      "  await Bun.stdout.write(JSON.stringify({ id: msg.id, outcome: 'primed', fields: { ready: 1 } }) + '\\n');",
      "}",
    ].join("\n"),
  );
  const shared = { cwd: home, io: "jsonl", workspace: "isolated", cleanupMs: TOOL_CLEANUP_MS } as const;
  const quick = cap.program("quick", {
    ...shared,
    cmd: [process.execPath, quickScript],
    actions: { prime: { input: {}, outcomes: { primed: { ready: "number" } } } },
  });
  const slow = cap.program("slow", {
    ...shared,
    cmd: [process.execPath, await writeDirectGatedToolScript(home), gateFile],
    actions: { work: { input: { tag: "string" }, outcomes: { worked: { answer: "number" } } } },
  });
  return compileProgram(
    program({
      name: "two-tool-cleanup",
      limit: TWO_TOOL_LIMIT,
      timeoutMs: TWO_TOOL_TIMEOUT_MS,
      caps: [quick, slow],
      initial: { answer: 0 },
      reducers: [reduce({ id: "save", when: "worked" }, { answer: "answer" })],
      rules: [
        on({ id: "start", when: "program.started" }, ({ request }) => request("quick.prime", {})),
        on({ id: "next", when: "primed" }, ({ request }) =>
          request("slow.work", {}, { payload: { tag: expr.lit("two") } }),
        ),
        on({ id: "done", when: "worked" }, ({ stop }) => stop("success")),
      ],
    }),
  );
}

/**
 * A run of two leased tools whose `slow` tool overruns its cleanup allowance, so the cleanup of
 * both is tried again once `slow` may stop. `environment` is the `quick` tool's.
 */
async function retireBesideSlowTool(daemon: PlainDaemon): Promise<LeaseVerdict> {
  const { home } = daemon.place;
  const gateFile = `${home}/allow-slow-exit`;
  const plan = await twoToolPlan(home, gateFile);
  const runId = "two-tools";
  const running = Promise.allSettled([
    daemon.host.programs.run({ id: runId, plan: JSON.parse(JSON.stringify(plan)), subject: "two-subject" }),
  ]);
  await waitForDeferredSettlingStatus(daemon, runId);
  const held = (await snapshot(daemon, runId)).endpoint.leaseBindings?.quick;
  if (!held) {
    throw new Error("Missing the quick tool's lease");
  }
  await Bun.write(gateFile, "exit");
  await running;
  const snap = await finished(daemon, runId);
  return {
    cut: snap.cut,
    isRetired: snap.endpoint.isRetired,
    fault: snap.endpoint.fault,
    fence: held.fence,
    environment: await environmentOf(daemon, held.environmentId),
  };
}

export { retireAfterLeaseChange, retireBesideSlowTool };
