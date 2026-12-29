import { trialCounts } from "./gym.ts";

type Counts = Parameters<typeof trialCounts>;

if (Bun.main === import.meta.path) {
  const counts: Counts = await Bun.stdin.json();
  await Bun.write(Bun.stdout, JSON.stringify(trialCounts(...counts)));
}

/** What a program that reads the plan and its rows as JSON counts from them, in a process of its own. */
function countedByConsumer(...counts: Counts): unknown {
  const child = Bun.spawnSync([process.execPath, import.meta.path], {
    stdin: new TextEncoder().encode(JSON.stringify(counts)),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(child.stderr.toString());
  }
  return JSON.parse(child.stdout.toString());
}

export { countedByConsumer };
