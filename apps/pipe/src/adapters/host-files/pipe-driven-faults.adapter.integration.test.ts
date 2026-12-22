import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { AdapterCatalog, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { ENTRY, env, framesOf, parent } from "./_managed-launch.ts";

/* What goes wrong between a program, its adapter and its client costs what went wrong, and never the program. */

const EXIT = 5;
const PICTURE_CHARS = 1_000_000;
const PICTURE = "A".repeat(PICTURE_CHARS);
const REWARD = 0.5;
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

async function pipe(args: readonly string[], input = ""): Promise<Ran> {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    env,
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

test("each message that does nothing is refused with its reason, and the good one goes through", async () => {
  await inFolder(async (root) => {
    const say = { name: "say", id: "good", payload: { text: "hello there" } };
    const input = [
      "nonsense",
      JSON.stringify({ name: "nope", id: "unknown" }),
      JSON.stringify({ ...say, id: "target", targetEntity: 7 }),
      JSON.stringify(say),
      JSON.stringify({ ...say, payload: { text: "another" } }),
      "",
    ].join("\n");
    const script = `read -r word; echo "got $word"; exit ${EXIT}`;
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(RUNNER),
      "--translator",
      "filter",
    ];
    const ran = await pipe([...args, "--", "/bin/sh", "-c", script], input);
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "refused")).toMatchObject([
      { reason: expect.stringContaining("one JSON object") },
      { id: "unknown", name: "nope" },
      { id: "target", reason: expect.stringContaining("targetEntity") },
      { id: "good", reason: expect.stringContaining("another action") },
    ]);
    const words = framesOf(`${root}/run`).flatMap((frame) => {
      if (frame.kind === "output" && "text" in frame) {
        return [frame.text];
      }
      return [];
    });
    expect(words.join("")).toBe("got hello there\n");
  });
});

test("lines an adapter cannot read are said and passed over, whatever bytes are in them", async () => {
  await inFolder(async (root) => {
    const script = `printf 'reward=${REWARD}\\nbad \\377 byte\\nloss=NaN\\nstep=2\\n'; exit ${EXIT}`;
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(RUNNER),
      "--translator",
      "filter",
    ];
    const ran = await pipe([...args, "--", "/bin/sh", "-c", script]);
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "fact")).toMatchObject([
      { fact: { payload: { metric: "reward", value: REWARD } } },
      { fact: { payload: { metric: "step", value: 2 } } },
    ]);
    expect(ofKind(ran, "gap")).toMatchObject([
      { reason: "unreadable", detail: expect.stringContaining("loss") },
    ]);
    expect(ofKind(ran, "process")).toMatchObject([{ event: "started" }, { event: "exited", code: EXIT }]);

    // What was recorded reads the same through a translator afterwards.
    const reading = JSON.stringify({ kind: "filter", interfaces: ["progress@1"] });
    const read = await pipe(["--read-v2", `${root}/run`, "--translator", reading]);
    expect(read.code).toBe(0);
    expect(ofKind(read, "fact")).toEqual(ofKind(ran, "fact"));
    expect(ofKind(read, "process")).toEqual([]);
  });
});

test("an adapter that stops answering is given up on, and the program runs to its own end", async () => {
  await inFolder(async (root) => {
    const helper = `echo '${JSON.stringify({ ...CATALOG, actions: {} })}'
      read -r first; echo '{"sequence":1,"facts":[],"input":[],"outcome":"accepted"}'
      echo "I am stuck" >&2; sleep 5`;
    const adapter = { kind: "executable", argv: ["/bin/sh", "-c", helper], timeoutMs: 100 };
    const args = [
      "--stream-v2",
      `${root}/run`,
      "--adapter",
      JSON.stringify(adapter),
      "--translator",
      "filter",
    ];
    const ran = await pipe([...args, "--", "/bin/sh", "-c", `echo one; echo two; exit ${EXIT}`]);
    expect(ran.code).toBe(EXIT);
    expect(ofKind(ran, "gap")).toMatchObject([
      { reason: "adapter-stopped", detail: expect.stringContaining("I am stuck") },
    ]);
    const frames = framesOf(`${root}/run`);
    expect(frames.at(-1)).toMatchObject({ kind: "closed", code: EXIT, isSealed: true });
  });
});

test("a message with a picture in it goes in as it came, however large it is", async () => {
  await inFolder(async (root) => {
    const content = [
      { type: "text", text: "look" },
      { type: "image", source: { type: "base64", data: PICTURE } },
    ];
    const line = JSON.stringify({ type: "user", uuid: "picture", message: { role: "user", content } });
    const args = ["--stream-v2", `${root}/run`, "--adapter", "claude-stream", "--translator", "desktop"];
    const script = `read -r line; printf '%s\\n' "$line"; exit ${EXIT}`;
    const ran = await pipe([...args, "--", "/bin/bash", "-c", script], `${line}\n`);
    expect({ code: ran.code, stderr: ran.stderr }).toEqual({ code: EXIT, stderr: "" });
    expect(ran.said).toEqual([JSON.parse(line)]);
    const entered = framesOf(`${root}/run`).find((frame) => frame.kind === "fact" && frame.fact === "input");
    expect(entered).toMatchObject({ payload: { input: "picture" } });
  });
});
