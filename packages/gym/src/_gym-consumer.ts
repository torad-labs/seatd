import { config } from "./_exercise.ts";
import { type EpisodeConfig, episode, trialCounts } from "./gym.ts";

type Request =
  | { readonly limits: EpisodeConfig["limits"] }
  | { readonly counts: Parameters<typeof trialCounts> };

function consume(request: Request): unknown {
  if ("counts" in request) {
    return trialCounts(...request.counts);
  }
  return episode("session", { ...config, limits: request.limits });
}

if (process.argv[1] === import.meta.path) {
  const request: Request = await Bun.stdin.json();
  await Bun.write(Bun.stdout, JSON.stringify(consume(request)));
}

function gymConsumer(request: Request): unknown {
  const child = Bun.spawnSync([process.execPath, import.meta.path], {
    stdin: new TextEncoder().encode(JSON.stringify(request)),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(child.stderr.toString());
  }
  return JSON.parse(child.stdout.toString());
}

export { gymConsumer };
