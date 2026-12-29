import { expect, test } from "bun:test";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { run } from "./_inspection.ts";
import { closedWorker, settlementContext } from "./_settled-worker.ts";

interface CleanupEnd {
  readonly kind: "settleCleanup";
  readonly result: "failed";
  readonly isResultKept?: true;
}

/** Writes the history of the closed run after its cleanup ended as `input`, and replays it by the command. */
async function replayed(input: CleanupEnd): Promise<unknown> {
  using dir = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const ctx = settlementContext(store, dir.path);
  closedWorker(ctx, dir.path);
  ctx.journal.commit(run, ctx.journal.read(run).revision, { at: Date.now(), input });
  const history = ctx.journal.history(run);
  const [plan, trace] = [`${dir.path}/plan.json`, `${dir.path}/trace.json`];
  await Bun.write(plan, JSON.stringify(history.admission.plan));
  await Bun.write(trace, JSON.stringify(history));
  const entry = `${import.meta.dir}/../main.ts`;
  const said = Bun.spawnSync([process.execPath, "--no-install", entry, "client", "replay", plan, trace]);
  if (!said.success) {
    throw new Error(said.stderr.toString());
  }
  return JSON.parse(said.stdout.toString());
}

test("the replay command reads a failed cleanup written before results were kept as the failure it was", async () => {
  expect(await replayed({ kind: "settleCleanup", result: "failed" })).toMatchObject({
    cleanup: "failed",
    disposition: "failure",
  });
});

test("the replay command reads a failed cleanup that kept the result as the result the run closed with", async () => {
  expect(await replayed({ kind: "settleCleanup", result: "failed", isResultKept: true })).toMatchObject({
    cleanup: "failed",
    disposition: "success",
  });
});
