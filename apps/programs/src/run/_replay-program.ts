import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import type { History } from "./reactions.policy.ts";
import type { Cut } from "./reactions.types.ts";

async function replayProgram(history: History): Promise<Cut> {
  using root = replayDirectory();
  const plan = `${root.path}/plan.json`;
  const trace = `${root.path}/history.json`;
  await Bun.write(plan, JSON.stringify(history.admission.plan));
  await Bun.write(trace, JSON.stringify(history));
  const entry = `${import.meta.dir}/../main.ts`;
  const result = Bun.spawnSync([process.execPath, "--no-install", entry, "client", "replay", plan, trace]);
  if (!result.success || result.stderr.length > 0) {
    throw new Error(`Replay exited ${result.exitCode}: ${result.stderr.toString()}`);
  }
  return JSON.parse(result.stdout.toString());
}

export { replayProgram };
