import { rmSync } from "node:fs";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { AdapterCatalog, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { ownStateHome } from "../../pipe/_pipe-state-home.ts";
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

const TOOK = /^took (?<quantity>\d+) ms/u;

/** `base`, whose catalog is `catalog`, reading how long each "took N ms" line says something took. */
function timing(base: Fields, catalog: AdapterCatalog): Fields {
  return {
    ...base,
    catalog: { ...catalog, interfaces: ["usage@1"], facts: { usage: { type: "object" } } },
    rules: [
      {
        name: "usage",
        regex: TOOK.source,
        payload: {
          quantity: "{number:quantity}",
          unit: "ms",
          scope: "run",
          measurement: "time",
          mode: "incremental",
          provenance: "tests",
        },
        evidence: "process",
      },
    ],
  };
}

interface Ran {
  readonly code: number;
  readonly said: readonly (JsonObject | undefined)[];
  readonly stderr: string;
}

/** A client that sends all it has at once and hangs up only after something. */
function lingering(input: string, until: () => Promise<unknown>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
      controller.enqueue(new TextEncoder().encode(input));
      await until();
      controller.close();
    },
  });
}

function sentBy(input: string | ReadableStream<Uint8Array>): Blob | ReadableStream<Uint8Array> {
  if (typeof input === "string") {
    return new Blob([input]);
  }
  return input;
}

async function pipe(
  args: readonly string[],
  input: string | ReadableStream<Uint8Array> = "",
  home?: string,
): Promise<Ran> {
  const state = ownStateHome();
  try {
    const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
      env: { ...env, ...Object.fromEntries([["HOME", home ?? state.folder]]) },
      stdin: sentBy(input),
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
  } finally {
    state.remove();
  }
}

async function inFolder<Outcome>(run: (root: string) => Promise<Outcome>): Promise<Outcome> {
  const root = parent();
  try {
    return await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** An adapter of the user's own that answers each request with the next of some lines, running `late` before the second. */
async function answering(path: string, answers: readonly unknown[], late = ""): Promise<string> {
  await Bun.write(path, JSON.stringify(answers.map((answer) => `${JSON.stringify(answer)}\n`)));
  const code = `const answers = await Bun.file(${JSON.stringify(path)}).json();
    let asked = 0;
    process.stdout.write(answers.shift());
    for await (const line of console) {
      asked += 1;
      if (asked === 2) { ${late} }
      process.stdout.write(answers.shift() ?? "");
    }`;
  return JSON.stringify({ kind: "executable", argv: [process.execPath, "-e", code] });
}

function ofKind(ran: Ran, kind: string): (JsonObject | undefined)[] {
  return ran.said.filter((event) => event?.kind === kind);
}

export { answering, CATALOG, inFolder, lingering, ofKind, pipe, RUNNER, timing };
