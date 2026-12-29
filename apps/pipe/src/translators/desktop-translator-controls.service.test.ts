import { expect, test } from "bun:test";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { controlLine } from "../acp/_acp-fake.ts";
import { translatedDesktop } from "./_desktop-routes.ts";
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

test("a compaction reports the wait and its actual outcome, without inventing a second wait", async () => {
  const desktop = await translatedDesktop();
  desktop.receive({ kind: "compaction", status: "started" });
  desktop.receive({ kind: "compaction", status: "over" });
  desktop.receive({ kind: "compaction", status: "started" });
  desktop.receive({ kind: "compaction", status: "finished", tokensBefore: 5000 });
  desktop.receive({ kind: "compaction", status: "finished", tokensBefore: 7000 });
  await desktop.gone();
  expect(
    desktop.shown.map(({ subtype, status, compact_result: outcome }) => [subtype, status, outcome]),
  ).toEqual([
    ["status", "compacting", undefined],
    ["status", null, undefined],
    ["status", "compacting", undefined],
    ["status", null, "success"],
    ["compact_boundary", undefined, undefined],
    ["compact_boundary", undefined, undefined],
  ]);
});

test("a delivery receipt or a late answer never supplies another request's result", async () => {
  const { session, adapter } = await translatedDesktop();
  const ask = JSON.stringify(controlLine("read", { subtype: "mcp_status" }));
  const first = requireAction((await session.onClient(ask)).actions);
  const sent = await session.onStream({
    kind: "outcome",
    child: 1,
    seq: 1,
    at: STEP_MS,
    receipt: { sender: "desktop", id: first.id, generation: 1, seq: 1, outcome: "applied" },
  });
  expect(sent.frames).toEqual([]);
  const reply = (action: string, name: string, generation: number): ReturnType<typeof factEvent> =>
    factEvent(
      makeFact("reply", "sessionReply", {
        generation,
        payload: {
          action,
          name,
          status: "done",
          result: { mcpServers: [] },
        },
      }),
      2,
    );
  expect((await session.onStream(reply(first.id, "get_usage", 1))).frames).toEqual([]);
  const replaced = await session.replace(2, adapter.catalog);
  expect(fieldOfFirst(replaced.frames, "response", "subtype")).toBe("error");
  const next = requireAction((await session.onClient(ask)).actions);
  expect((await session.onStream(reply(first.id, "mcp_status", 1))).frames).toEqual([]);
  const answer = reply(next.id, "mcp_status", 2);
  expect(fieldOfFirst((await session.onStream(answer)).frames, "response", "subtype")).toBe("success");
  expect((await session.onStream(answer)).frames).toEqual([]);
  expect((await session.close()).frames).toEqual([]);
});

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
  expect(parseFrames(t2.frames)[0]?.task_type).toBe("local_workflow");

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
