import { expect, test } from "bun:test";
import type { PipeStreamV2Body, PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { factBodyFromAdapterFact } from "@seatd/protocol/pipe-stream-v2-facts";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import { Replay } from "./pipe-replay.service.ts";

const OWNER = "writer";
const STEP = { generation: 1, catalogRev: 1 } as const;
const started = `${JSON.stringify({
  type: "system",
  subtype: "task_started",
  description: "Serve",
  ...Object.fromEntries([["task_id", "t"]]),
})}\n`;
const refused = `${JSON.stringify({
  type: "control_response",
  response: { subtype: "error", error: "it is over", ...Object.fromEntries([["request_id", "stop"]]) },
})}\n`;

function output(text: string): PipeStreamV2Body {
  return { kind: "output", descriptor: "stdout", text };
}

test("a recorded stop of a task is replayed, so what the program answered it is told again", async () => {
  const { driver } = claudeStreamAdapter(OWNER);
  await driver.initialize(1);
  const [begun] = (await driver.receive({ generation: 1, chunk: started })).facts;
  if (begun === undefined) {
    throw new Error("no task");
  }
  const task = String(begun.payload.task);
  await driver.act({ generation: 1, id: "stop", actor: OWNER, name: "stop_task", payload: { task } });
  const { facts } = await driver.receive({ generation: 1, chunk: refused });
  expect(facts.map(({ name }) => name)).toEqual(["taskStopRefused"]);
  const action = { sender: OWNER, actionId: "stop" } as const;
  const bodies: PipeStreamV2Body[] = [
    output(started),
    factBodyFromAdapterFact(begun, 1),
    { kind: "action", ...STEP, ...action, action: "stop_task", args: { task }, entity: task },
    { kind: "outcome", ...STEP, actionId: "stop", status: "uncertain", payload: { sender: OWNER } },
    output(refused),
    ...facts.map((fact) => factBodyFromAdapterFact(fact, 1)),
  ];
  const frames = bodies.map(
    (body, index): PipeStreamV2Frame => ({
      v: 2,
      source: "s",
      child: 1,
      seq: index + 1,
      at: index,
      ...body,
    }),
  );
  const replayed = await new Replay(claudeStreamAdapter(OWNER), OWNER).replay(frames);
  expect(replayed.map(({ name }) => name)).toEqual(["taskStarted", "taskStopRefused"]);
});
