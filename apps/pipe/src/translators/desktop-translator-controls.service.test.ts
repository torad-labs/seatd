import { expect, test } from "bun:test";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";

import { asked, openDesktop } from "./_desktop-session.ts";
import {
  factEvent,
  fieldOfFirst,
  makeFact,
  parseFrames,
  requireAction,
  STEP_MS,
} from "./_translator-test-fixtures.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";
import { wireObject } from "./translator-wire.policy.ts";

const SEQ_THREE = 3;
const SEQ_FOUR = 4;

function taskIdsOf(frames: readonly string[]): unknown[] {
  const [, snapshot] = parseFrames(frames);
  if (snapshot === undefined || !Array.isArray(snapshot.tasks)) {
    return [];
  }
  return snapshot.tasks.filter(isObject).map((task) => task.task_id);
}

test("desktopTranslator tracks multi-producer tasks and stop_task capabilities", async () => {
  const session = await openDesktop();
  const t1 = await session.onStream(
    factEvent(
      makeFact("t1", "taskStarted", {
        payload: { task: "bg-1", kind: "background", parent: "root", owner: "agent-a", stop: "cap-stop-1" },
      }),
      1,
    ),
  );
  const t2 = await session.onStream(
    factEvent(
      makeFact("t2", "taskStarted", {
        payload: { task: "wf-1", kind: "workflow", parent: "root", owner: "coordinator" },
      }),
      2,
    ),
  );
  expect(parseFrames(t1.frames)[0]?.subtype).toBe("task_started");
  expect(taskIdsOf(t2.frames)).toEqual(["bg-1", "wf-1"]);
  expect(parseFrames(t2.frames)[0]?.task_type).toBe("local_workflow");

  const stopReq = asked(
    "st-1",
    wireObject([
      ["subtype", "stop_task"],
      ["task_id", "bg-1"],
    ]),
  );
  const first = requireAction((await session.onClient(stopReq)).actions);
  const retry = requireAction((await session.onClient(stopReq)).actions);
  expect(first.name).toBe("stop_task");
  const applied = (id: string): ReturnType<TranslatorSession["onStream"]> =>
    session.onStream({
      kind: "outcome",
      child: 1,
      seq: SEQ_THREE,
      at: STEP_MS,
      receipt: { sender: "desktop", id, generation: 1, seq: 1, outcome: "applied" },
    });
  expect(fieldOfFirst((await applied(retry.id)).frames, "response", "request_id")).toBe("st-1");
  expect((await applied(retry.id)).frames).toEqual([]);
  expect(fieldOfFirst((await applied(first.id)).frames, "response", "request_id")).toBe("st-1");
  await session.close();
});

test("desktopTranslator settles only its own model control requests", async () => {
  const session = await openDesktop();
  const modelLine = asked("m-1", { subtype: "set_model", model: "gem-4-carbon" });
  expect(requireAction((await session.onClient(modelLine)).actions).name).toBe("set_model");
  const foreign = await session.onStream({
    kind: "outcome",
    child: 1,
    seq: 1,
    at: STEP_MS,
    receipt: { sender: "other", id: "m-1", generation: 1, seq: 1, outcome: "applied" },
  });
  expect(foreign.frames).toEqual([]);
  for (const outcome of ["accepted", "uncertain"] as const) {
    const pending = await session.onStream({
      kind: "outcome",
      child: 1,
      seq: 1,
      at: STEP_MS,
      receipt: { sender: "desktop", id: "m-1", generation: 1, seq: 1, outcome },
    });
    expect(pending.frames).toEqual([]);
  }
  const modelRefused = await session.onStream({
    kind: "outcome",
    child: 1,
    seq: SEQ_THREE,
    at: SEQ_THREE * STEP_MS,
    receipt: {
      sender: "desktop",
      id: "m-1",
      generation: 1,
      seq: 1,
      outcome: "refused",
      reason: "driver_refused",
      detail: "unknown model",
    },
  });
  expect(fieldOfFirst(modelRefused.frames, "response", "subtype")).toBe("error");

  await session.close();
});

test("desktopTranslator acknowledges applied effort changes", async () => {
  const session = await openDesktop();
  const effortLine = asked("e-1", { subtype: "apply_flag_settings", settings: { effortLevel: "high" } });
  expect(requireAction((await session.onClient(effortLine)).actions).name).toBe("set_effort");
  const effortApplied = await session.onStream({
    kind: "outcome",
    child: 1,
    seq: SEQ_FOUR,
    at: SEQ_FOUR * STEP_MS,
    receipt: { sender: "desktop", id: "e-1", generation: 1, seq: 2, outcome: "applied" },
  });
  expect(fieldOfFirst(effortApplied.frames, "response", "subtype")).toBe("success");
  await session.close();
});
