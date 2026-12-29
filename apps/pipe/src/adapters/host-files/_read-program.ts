import type { AdapterCatalog, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { ENTRY, env, framesOf, launchProgram } from "./_managed-launch.ts";

/* A program that an adapter with no action reads, what the journal has of it, and that read once more. */

const CATALOG: AdapterCatalog = {
  adapter: "tests",
  revision: "1",
  interfaces: ["progress@1"],
  facts: { progress: { type: "object" } },
  actions: {},
  evidenceKinds: ["process"],
};
const TESTS: Fields = {
  kind: "declarative",
  framing: "line",
  shouldReadStderr: true,
  catalog: CATALOG,
  rules: [
    {
      name: "progress",
      regex: /^(?<value>\d+) (?<metric>\w+)/u.source,
      payload: { metric: "{metric}", value: "{number:value}" },
      evidence: "process",
    },
  ],
  templates: {},
};
type Launched = Bun.Subprocess<"pipe", "pipe", "pipe">;

function start(root: string, script: string, how: { translator?: string; adapter?: Fields } = {}): Launched {
  const { translator = "passthrough", adapter = TESTS } = how;
  const program = ["/bin/sh", "-c", script];
  if (translator === "managed") {
    return launchProgram(root, JSON.stringify(adapter), program);
  }
  const asked = ["--stream-v2", `${root}/run`, "--adapter", JSON.stringify(adapter)];
  return Bun.spawn([process.execPath, ENTRY, ...asked, "--translator", translator, "--", ...program], {
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

function measured(root: string): unknown[] {
  return framesOf(`${root}/run`).flatMap((frame) => {
    if (frame.kind === "fact") {
      return [frame.payload];
    }
    return [];
  });
}

/** Reads the recording again. It ends well, and in silence, when that gives the facts the recording has. */
async function replayed(
  root: string,
  adapter = TESTS,
  ...flags: readonly string[]
): Promise<{ readonly code: number; readonly said: string }> {
  const profile = `${root}/profile.json`;
  await Bun.write(profile, JSON.stringify({ pipeAdapter: adapter }));
  const replay = Bun.spawn([process.execPath, ENTRY, "adapter", "test", profile, `${root}/run`, ...flags], {
    env,
    stdout: "ignore",
    stderr: "pipe",
  });
  return { code: await replay.exited, said: await new Response(replay.stderr).text() };
}

export { CATALOG, measured, replayed, start, TESTS };
