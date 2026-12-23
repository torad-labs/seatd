import { expect, test } from "bun:test";
import { encodePipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Body } from "@seatd/protocol/pipe-stream-v2.types";
import type { WorkflowCase, WorkflowFact } from "@seatd/workflow/plan";
import { planOf, running, worker } from "./_fixtures.ts";
import { brief } from "./managed.adapter.ts";
import { simulate, start, supply } from "./simulation.service.ts";

const EXPECTED = { outcome: "accepted", output: { value: "yes" } };
const RECORD = { source: "source", sender: "worker", actionId: "invocation", generation: 1 };
const PLAN = planOf({ work: worker("done") });

function lines(frames: PipeStreamV2Body[]): string {
  return frames
    .map((frame, index) => {
      const wire = encodePipeStreamV2Frame({
        v: 2,
        source: RECORD.source,
        child: 1,
        at: index,
        seq: index + 1,
        ...frame,
      });
      if (!wire.ok) {
        throw new Error(wire.error.reason);
      }
      return new TextDecoder().decode(wire.value);
    })
    .join("");
}

function fixture(
  options: {
    hasGap?: boolean;
    entrant?: string;
    reply?: string;
    contributor?: string;
    text?: string;
    isMixed?: boolean;
  } = {},
): WorkflowCase {
  const run = running("case", PLAN);
  const [effect] = run.effects;
  if (effect === undefined) {
    throw new Error("missing effect");
  }
  const text = brief(run, { ...effect, id: RECORD.actionId });
  const envelope = { generation: 1, catalogRev: 1 } as const;
  const body = { kind: "fact", evidence: "protocol", ...envelope } as const;
  const frames: PipeStreamV2Body[] = [
    {
      kind: "action",
      ...envelope,
      sender: RECORD.sender,
      actionId: RECORD.actionId,
      action: "input",
      args: { text: options.text ?? text },
    },
    { ...body, fact: "turnOpened", factId: "o", payload: { turn: "t", opener: RECORD.actionId } },
    {
      ...body,
      fact: "input",
      factId: "i",
      parents: ["o"],
      payload: { input: options.entrant ?? RECORD.actionId, status: "entered", turn: "t" },
    },
    {
      ...body,
      fact: "turnEnded",
      factId: "r",
      parents: ["o"],
      payload: {
        turn: "t",
        opener: RECORD.actionId,
        status: "succeeded",
        reply: options.reply ?? JSON.stringify(EXPECTED.output),
        contributors: [options.contributor ?? RECORD.actionId],
        unconfirmed: [],
      },
    },
  ];
  if (options.hasGap === true) {
    frames.push({ kind: "gap", reason: "stream-incomplete", stream: "stdout" });
  }
  frames.push({ kind: "closed", code: 0, isSealed: true });
  let ndjson = lines(frames);
  if (options.isMixed === true) {
    ndjson = ndjson.replaceAll('"child":1', '"child":2').replace('"child":2', '"child":1');
  }
  const fact: WorkflowFact = {
    node: "work",
    ...EXPECTED,
    journal: { ...RECORD, ndjson },
  };
  return { name: "case", terminal: "end", effects: ["work"], facts: [fact] };
}

test("only the complete recording for this input with a proven uncontaminated reply can pass", () => {
  expect(simulate(PLAN, fixture()).status).toBe("end");
  expect(() => simulate(PLAN, fixture({ isMixed: true }))).toThrow("incomplete");
  expect(() => simulate(PLAN, fixture({ text: "foreign brief" }))).toThrow("original input");
  expect(() => simulate(PLAN, fixture({ hasGap: true }))).toThrow("incomplete");
  expect(() => simulate(PLAN, fixture({ entrant: "other" }))).toThrow("entry");
  expect(() => simulate(PLAN, fixture({ contributor: "foreign" }))).toThrow("contributions");
  expect(() => simulate(PLAN, fixture({ reply: '{"value":"other"}' }))).toThrow("disagrees");
});

test("managed projections expose only selected facts without filtering causal evidence or trusting reply fields", () => {
  const plan = {
    ...planOf({
      work: worker("follow"),
      follow: { ...worker("done"), reads: [{ node: "work", field: "$pipeFacts" }] },
    }),
    translator: { facts: ["turnOpened"] },
  };
  const scenario = fixture();
  const run = start(plan, scenario);
  const [first] = scenario.facts;
  if (first === undefined) {
    throw new Error("missing recording");
  }
  const options = { at: 1, expected: undefined };
  const seen = supply(run, first, options);
  expect(run.effects[1]?.inputs[0]).toMatchObject([{ fact: "turnOpened" }, { fact: "turnEnded" }]);
  const edited = start({ ...plan, translator: {} }, scenario);
  expect(supply(edited, first, { ...options, expected: seen })).toBeUndefined();
  expect(() => supply(edited, { node: "work", ...EXPECTED }, options)).toThrow("require a journal");
  supply(edited, first, options);
  expect(edited.effects[1]?.inputs[0]).toMatchObject([{ fact: "turnEnded" }]);
});

test("replay stops at the first activity whose inputs differ", () => {
  const edited = planOf({
    work: { ...worker("done"), reads: [{ node: "other", field: "x", fallback: "new" }] },
  });
  const original = simulate(PLAN, fixture());
  expect(simulate(edited, fixture(), original)).toMatchObject({ unknown: "work" });
});
