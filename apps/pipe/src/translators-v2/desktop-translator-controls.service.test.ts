import { expect, test } from "bun:test";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import {
  DESKTOP_FULL_CATALOG,
  factEvent,
  fieldOfFirst,
  makeFact,
  parseFrames,
  requireAction,
  STEP_MS,
} from "./_translator-test-fixtures.ts";
import { desktopTranslator } from "./desktop-translator.service.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";
import { openTranslator } from "./pipe-translator.service.ts";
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

async function openDesktop(sessionId: string): Promise<TranslatorSession> {
  const opened = await openTranslator(
    desktopTranslator({
      model: "gem-4-neon",
      effort: "medium",
      timestamp: () => "2026-12-21T08:00:00.000Z",
    }),
    {
      source: `pipe:${sessionId}`,
      sessionId,
      actor: "desktop",
      generation: 1,
      catalog: DESKTOP_FULL_CATALOG,
    },
  );
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  return opened.session;
}

test("desktopTranslator tracks multi-producer tasks and stop_task capabilities", async () => {
  const session = await openDesktop("sess-tasks");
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

  const stopReq = JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", "st-1"],
      [
        "request",
        wireObject([
          ["subtype", "stop_task"],
          ["task_id", "bg-1"],
        ]),
      ],
    ]),
  );
  expect(requireAction((await session.onClient(stopReq)).actions).name).toBe("stop_task");
  await session.close();
});

test("desktopTranslator settles only its own model control requests", async () => {
  const session = await openDesktop("sess-ctrl");
  const modelLine = JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", "m-1"],
      ["request", { subtype: "set_model", model: "gem-4-carbon" }],
    ]),
  );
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
  const session = await openDesktop("sess-effort");
  const effortLine = JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", "e-1"],
      ["request", { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }],
    ]),
  );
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

test("desktopTranslator runs /clear replacement handshake across generations", async () => {
  const session = await openDesktop("sess-clear");
  const clearLine = JSON.stringify({
    type: "user",
    uuid: "u-clear",
    origin: { kind: "human" },
    message: { role: "user", content: "/clear" },
  });
  const clear = requireAction((await session.onClient(clearLine)).actions);
  expect(clear.name).toBe("clear");
  await session.onStream({
    kind: "outcome",
    child: 1,
    seq: 1,
    at: STEP_MS,
    receipt: { sender: "desktop", id: clear.id, generation: 1, seq: 1, outcome: "applied" },
  });
  const clearFrames = parseFrames((await session.replace(2, DESKTOP_FULL_CATALOG)).frames);
  expect(clearFrames.map((frame) => frame.type)).toEqual(["conversation_reset", "system", "user", "result"]);
  expect(clearFrames[0]?.user_message_uuid).toBe("u-clear");
  expect(clearFrames[SEQ_THREE]?.num_turns).toBe(0);
  await session.close();
});
