import { afterAll, beforeAll, expect, test } from "bun:test";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { buildWorkflow } from "@seatd/workflow/compiler";
import type { Json, WorkflowTranslator } from "@seatd/workflow/plan";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { derivedAt, type Translated, translate, translateRecording } from "./translate.service.ts";

const LIMIT_MS = 30_000;
/** Long enough for the program to start on a busy machine, and what is left of it when it first answers. */
const LATE_MS = 5000;
const LEFT_MS = 900;
const DRIP_MS = 150;
const DRIPS = 40;
const GOOD = 3;
const BACKLOG = 300;
/** Each state is within its own limit, and all of them together are more than one answer may hold. */
const BIG = 60_000;

const REDUCERS = `
export function reduce({ state, frame }) {
  const count = Number(state ?? 0) + 1;
  if (typeof frame.payload?.until === "number") while (Date.now() < frame.payload.until) {}
  if (frame.payload?.does === "crash") throw new Error("no");
  if (frame.payload?.does === "drip") Bun.sleepSync(${DRIP_MS});
  if (frame.payload?.does === "hang") while (true) {}
  if (frame.payload?.does === "lie") return { state: count, facts: [{ fact: "undeclared", payload: {} }] };
  return { state: count, facts: [{ fact: "counted", payload: { count } }] };
}
export function hoard({ state }) {
  return { state: { count: Number(state?.count ?? 0) + 1, padding: "x".repeat(${BIG}) } };
}
`;

using place = replayDirectory();
const translators = new Map<string, WorkflowTranslator>();

async function built(entry: string): Promise<WorkflowTranslator> {
  const path = `${place.path}/${entry}.ts`;
  await Bun.write(
    path,
    `import { flow, human, implementation, workflow } from "@seatd/workflow";
const gate = human("gate", { role: "lead", deadline: "30s", protects: [] });
export default workflow("w", flow(gate), {
  translator: { derives: ["counted"], run: implementation("./reducers.ts", "${entry}") },
});
`,
  );
  const { translator } = await buildWorkflow(path);
  if (translator === undefined) {
    throw new Error("the plan has no translator");
  }
  return translator;
}

beforeAll(async () => {
  await Bun.write(`${place.path}/reducers.ts`, REDUCERS);
  await Promise.all(
    ["reduce", "hoard"].map(async (entry) => {
      translators.set(entry, await built(entry));
    }),
  );
});
afterAll(() => {
  place[Symbol.dispose]();
});

function frame(seq: number, does = "count"): PipeStreamV2Frame {
  return {
    v: 2,
    source: "s",
    child: 1,
    seq,
    at: seq,
    kind: "fact",
    generation: 1,
    catalogRev: 1,
    evidence: "protocol",
    fact: "progress",
    factId: `f${seq}`,
    payload: { does },
  };
}

function ask(
  entry: string,
  frames: readonly PipeStreamV2Frame[],
  state: Json = null,
): Promise<readonly Translated[]> {
  return translate(
    translators.get(entry),
    { state, frames },
    { root: place.path, deadline: Date.now() + LIMIT_MS, signal: new AbortController().signal },
  );
}

const upTo = (does: string): PipeStreamV2Frame[] => [
  frame(1),
  frame(2),
  frame(GOOD),
  frame(GOOD + 1, does),
  frame(GOOD + 2),
];

test.each(["crash", "hang", "lie"])(
  "a reducer that would %s at a frame still gives what it made of those before it",
  async (does) => {
    const steps = await ask("reduce", upTo(does));
    expect(steps.map(({ state }) => state)).toEqual([1, 2, GOOD]);
    expect(steps.at(-1)?.events[0]).toMatchObject({ fact: "counted", payload: { count: GOOD } });
  },
  LIMIT_MS,
);

test("what was read just before the deadline is given while there is still time to commit it", async () => {
  const deadline = Date.now() + LATE_MS;
  const first = { ...frame(1), payload: { until: deadline - LEFT_MS } };
  const steps = await translate(
    translators.get("reduce"),
    { state: null, frames: [first, frame(2, "hang")] },
    { root: place.path, deadline, signal: new AbortController().signal },
  );
  expect(steps).toHaveLength(1);
  expect(Date.now()).toBeLessThan(deadline);
});

test("a program that never stops answering is cut off in time to commit what it said", async () => {
  const deadline = Date.now() + LATE_MS;
  const frames = Array.from({ length: DRIPS }, (_, index) => frame(index + 1, "drip"));
  const steps = await translate(
    translators.get("reduce"),
    { state: null, frames },
    { root: place.path, deadline, signal: new AbortController().signal },
  );
  expect(steps.length).toBeGreaterThan(0);
  expect(steps.length).toBeLessThan(DRIPS);
  expect(deadline - Date.now()).toBeGreaterThan(LEFT_MS / 2);
});

test("the frame it fails at fails the reading only when it is the next one, live and recorded", async () => {
  await expect(ask("reduce", upTo("crash").slice(GOOD), GOOD)).rejects.toThrow("invocation failed");
  await expect(ask("reduce", upTo("lie").slice(GOOD), GOOD)).rejects.toThrow("does not declare");
  const recording = translateRecording(translators.get("reduce"), upTo("crash"));
  expect(derivedAt(recording, GOOD - 1)).toHaveLength(1);
  expect(() => derivedAt(recording, GOOD)).toThrow("invocation failed");
});

test("states too large to be answered together are read in as many turns as they take", async () => {
  const frames = Array.from({ length: BACKLOG }, (_, index) => frame(index + 1));
  const first = await ask("hoard", frames);
  expect(first.length).toBeGreaterThan(0);
  expect(first.length).toBeLessThan(BACKLOG);
  const rest = await ask("hoard", frames.slice(first.length), first.at(-1)?.state);
  expect(first.length + rest.length).toBe(BACKLOG);
  expect(rest.at(-1)?.state).toMatchObject({ count: BACKLOG });
});
