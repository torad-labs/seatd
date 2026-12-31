import { expect, test } from "bun:test";
import { cap, on, program } from "@seatd/program";
import { compileProgram, type ProgramPlan } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { isolateLiveOf, primaryBindingOf } from "../run/cluster-order.policy.ts";
import { isolateChecker } from "../run/isolate-endpoint.adapter.ts";
import { isInFlightChildStillLive } from "./child-liveness.ts";

const THIRTY_DAYS_MS = 2_592_000_000;

function workerPlan(cwd: string, script: string, secret: string): ProgramPlan {
  const worker = cap.program("worker", {
    cmd: [process.execPath, script],
    cwd,
    io: "stdio",
    sandbox: { profile: "worker", deniedPaths: [secret] },
    actions: { probe: { input: {}, outcomes: { probed: { stdout: "string" }, failed: {} } } },
  });
  return compileProgram(
    program({
      name: "isolated-child",
      caps: [worker],
      timeoutMs: THIRTY_DAYS_MS,
      limit: 2,
      initial: {},
      reducers: [],
      rules: [
        on({ id: "go", when: "program.started" }, ({ request }) => request("worker.probe", {})),
        on({ id: "done", when: "probed" }, ({ stop }) => stop("success")),
        on({ id: "lost", when: "failed" }, ({ stop }) => stop("failure")),
      ],
    }),
  );
}

test("a sent isolate stays live during a 30-day grant and stops being live after the process exits", async () => {
  using root = replayDirectory();
  using workspace = replayDirectory();
  using store = new WorkflowStore(`${root.path}/workflows.sqlite`);
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const run = "isolated-child";
  const script = `${workspace.path}/probe.ts`;
  const secret = `${root.path}/sealed.txt`;
  await Bun.write(secret, "held-out");
  await Bun.write(
    script,
    `await Bun.sleep(60); console.log(await Bun.file(${JSON.stringify(secret)}).text().catch(() => ""));`,
  );
  const baseline = Bun.spawn([process.execPath, script], { cwd: workspace.path, stdout: "pipe" });
  expect(await new Response(baseline.stdout).text()).toBe("held-out\n");
  expect(await baseline.exited).toBe(0);
  const plan = workerPlan(workspace.path, script, secret);
  const entry = plan.caps?.[0];
  if (entry?.kind !== "pipe-tool") {
    throw new Error("Missing worker");
  }
  const started = Date.now();
  const deadline = started + THIRTY_DAYS_MS;
  const row = { run, key: "child-key", subject: "test", plan, started };
  const live = isolateLiveOf(row, entry, "worker");
  const capLives = { worker: live };
  const primary = primaryBindingOf(row, capLives);
  rows.bindCluster(row, { primary, capLives, leaseBindings: {} }, journal);
  const request = journal.commit(run, 0, { input: { kind: "reduce" }, at: started })?.request;
  if (!request) {
    throw new Error("Missing request");
  }
  journal.commit(run, 1, { input: { kind: "dispatch", binding: primary.binding }, at: started });
  const { signal } = new AbortController();
  const ctx = { rows, journal, links: new Links(store), signal, store };
  expect(await isInFlightChildStillLive(ctx, run, { deadline })).toBe(false);
  const pending = isolateChecker({
    root: root.path,
    broker: rows.broker,
    endpoint: entry.endpoint,
    capId: entry.id,
    live,
    deadline,
    signal,
  }).send(request);
  expect(await isInFlightChildStillLive(ctx, run, { deadline })).toBe(true);
  expect(await isInFlightChildStillLive(ctx, run, { deadline: started })).toBe(false);
  expect(await pending).toMatchObject({ outcome: "probed", fields: { stdout: "\n" } });
  expect(await isInFlightChildStillLive(ctx, run, { deadline })).toBe(false);
});
