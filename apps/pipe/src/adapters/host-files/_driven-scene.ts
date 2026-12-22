import { rmSync } from "node:fs";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { AdapterCatalog, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { ENTRY, env, parent } from "./_managed-launch.ts";

/* A program run through `seatd-pipe` by somebody who writes to it and reads what comes back. */

const CATALOG: AdapterCatalog = {
  adapter: "runner",
  revision: "1",
  interfaces: ["progress@1"],
  facts: { progress: { type: "object" } },
  actions: { say: { type: "object", required: ["text"] } },
  evidenceKinds: ["process"],
};
const RUNNER: Fields = {
  kind: "declarative",
  framing: "line",
  catalog: CATALOG,
  rules: [
    {
      name: "progress",
      regex: /^(?<metric>\w+)=(?<value>\S+)$/u.source,
      payload: { metric: "{metric}", value: "{number:value}" },
      evidence: "process",
    },
  ],
  templates: { say: "{text}" },
};

interface Ran {
  readonly code: number;
  readonly said: readonly (JsonObject | undefined)[];
  readonly stderr: string;
}

async function pipe(args: readonly string[], input = "", home?: string): Promise<Ran> {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    env: { ...env, ...(home !== undefined && Object.fromEntries([["HOME", home]])) },
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const said = stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
  return { code, said, stderr };
}

async function inFolder(run: (root: string) => Promise<void>): Promise<void> {
  const root = parent();
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function ofKind(ran: Ran, kind: string): (JsonObject | undefined)[] {
  return ran.said.filter((event) => event?.kind === kind);
}

export { CATALOG, inFolder, ofKind, pipe, RUNNER };
