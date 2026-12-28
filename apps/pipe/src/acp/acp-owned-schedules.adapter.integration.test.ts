import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, SdkBridgeHandle, SdkBridgeOptions } from "./acp.types.ts";
import {
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { isScheduleDescription } from "./acp-open-tools.policy.ts";
import { OWNED_SCHEDULE_SERVER } from "./acp-owned-schedule-mcp.service.ts";
import { runAcpSession } from "./acp-session.service.ts";

const TIME_ZERO = 0;
const TWO_PROMPTS = 2;
const FOLLOW_UP = "Is the chat still open?";

/** Calls one of the owned connector's tools as `agy` does; the reply's text, or its error's message. */
async function callTool(bridge: SdkBridgeHandle, name: string, args: JsonRecord): Promise<JsonRecord> {
  const response = await fetch(`${bridge.urlPrefix}/${OWNED_SCHEDULE_SERVER}`, {
    method: "POST",
    headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const json: unknown = await response.json();
  if (!(response.ok && isJsonRecord(json))) {
    throw new Error("the owned scheduler did not answer");
  }
  return json;
}

function textOf(reply: JsonRecord): string {
  return JSON.stringify(recordField(reply, "result") ?? {});
}

async function armSchedule(bridge: SdkBridgeHandle, prompt: string): Promise<void> {
  const reply = await callTool(bridge, "schedule", { delaySeconds: 1, prompt });
  if (reply.result === undefined) {
    throw new Error("the owned scheduler did not accept the test timer");
  }
}

interface ScheduleWorld {
  readonly agy: FakeAgy;
  readonly emitted: readonly JsonRecord[];
  readonly transcriptLines: readonly string[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  readonly wakeups: ReadonlySet<() => void>;
  readonly bridge: SdkBridgeHandle;
}

async function openWorld(): Promise<ScheduleWorld> {
  const wakeups = new Set<() => void>();
  const agy = createFakeAgy(() => ({ kind: "result", result: ROSTER_RESULT }));
  const harness = createSessionHarness({ agy, argv: [] });
  const stdin = createLineStream();
  let bridge: SdkBridgeHandle | undefined;
  const running = runAcpSession(
    {
      ...harness.deps,
      ownedScheduleClock: {
        now: () => TIME_ZERO,
        armAt: (_at: number, wake: () => void): (() => void) => {
          wakeups.add(wake);
          return (): void => {
            wakeups.delete(wake);
          };
        },
      },
      async startSdkBridge(options: SdkBridgeOptions): Promise<SdkBridgeHandle> {
        bridge = await startSdkMcpBridge(options);
        return bridge;
      },
    },
    stdin.iterable,
  );
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined && bridge !== undefined);
  if (bridge === undefined) {
    throw new Error("the test session did not open the owned schedule connector");
  }
  return {
    agy,
    emitted: harness.emitted,
    transcriptLines: harness.transcriptLines,
    stdin,
    running,
    wakeups,
    bridge,
  };
}

function ownedTaskIds(lines: readonly JsonRecord[]): readonly string[] {
  return lines.flatMap((line) => {
    const id = stringField(line, "task_id");
    if (line.subtype === "task_started" && id?.startsWith("seatd-schedule-") === true) {
      return [id];
    }
    return [];
  });
}

/**
 * How the wake-up of the schedule whose prompt is `prompt` reached Claude Desktop and the transcript, and whether the
 * message the person did type is recorded as one nobody typed.
 */
function wakeOf(world: ScheduleWorld, prompt: string): JsonRecord {
  const isWake = (line: JsonRecord): boolean =>
    line.type === "user" && JSON.stringify(line.message).includes(prompt);
  const recorded: JsonRecord[] = [];
  for (const raw of world.transcriptLines) {
    const line = parseJsonRecordLine(raw);
    if (line !== undefined) {
      recorded.push(line);
    }
  }
  const typed = recorded.find((line) => JSON.stringify(line.message).includes(FOLLOW_UP));
  return {
    shown: world.emitted.find(isWake) ?? null,
    recorded: recorded.find(isWake) ?? null,
    isTypedMarkedMeta: typed?.isMeta === true,
  };
}

/** A wake-up shown and recorded as nobody's typing, beside a typed message that stays the person's. */
const WAKE_NOT_TYPED: JsonRecord = {
  shown: { isSynthetic: true },
  recorded: { isMeta: true, origin: { kind: "seatd_schedule" } },
  isTypedMarkedMeta: false,
};

test("Desktop can send a message and stop one of two Seatd-owned schedules", async () => {
  const world = await openWorld();
  const { agy, bridge, emitted, stdin, wakeups } = world;
  try {
    await armSchedule(bridge, "Alpha wakeup");
    await armSchedule(bridge, "Beta wakeup");
    const [alpha, beta] = ownedTaskIds(emitted);
    expect(alpha).toBeDefined();
    expect(beta).toBeDefined();

    stdin.push({ type: "user", uuid: "follow-up", message: { role: "user", content: FOLLOW_UP } });
    await waitUntil(() => emitted.some((line) => line.type === "result"));
    const beforeStop = agy.calls.filter(({ method }) => method === "prompt");
    expect(beforeStop).toHaveLength(1);
    expect(JSON.stringify(beforeStop)).toContain(FOLLOW_UP);

    stdin.push(
      controlLine(
        "stop-alpha",
        wireObject([
          ["subtype", "stop_task"],
          ["task_id", alpha],
        ]),
      ),
    );
    await waitUntil(() => findControlReply(emitted, "stop-alpha") !== undefined);
    expect(findControlReply(emitted, "stop-alpha")).toMatchObject({ response: { subtype: "success" } });
    expect(emitted).toContainEqual(
      expect.objectContaining(
        wireObject([
          ["subtype", "task_notification"],
          ["task_id", alpha],
          ["status", "stopped"],
        ]),
      ),
    );

    expect(emitted.findLast((line) => line.subtype === "background_tasks_changed")).toMatchObject({
      tasks: [wireObject([["task_id", beta]])],
    });
    for (const wake of [...wakeups]) {
      wake();
    }
    const prompts = (): FakeAgy["calls"] => agy.calls.filter(({ method }) => method === "prompt");
    await waitUntil(() => prompts().length === TWO_PROMPTS);
    expect(JSON.stringify(prompts().at(-1))).toContain("Beta wakeup");
    expect(JSON.stringify(prompts())).not.toContain("Alpha wakeup");
    expect(agy.calls.some(({ method }) => method === "stop")).toBe(false);
  } finally {
    stdin.end();
    await world.running;
  }
  // The wake-up is the schedule's, not the person's: neither its frame nor its transcript row is drawn as typed.
  expect(wakeOf(world, "Beta wakeup")).toMatchObject(WAKE_NOT_TYPED);
});

test("a Seatd-owned schedule is shown as a wakeup, never as one of agy's own schedule steps", async () => {
  const world = await openWorld();
  try {
    await armSchedule(world.bridge, "Alpha wakeup");
    await callTool(world.bridge, "schedule", { cron: "25 * * * *", prompt: "Beta wakeup" });
    const shown = world.emitted
      .filter((line) => line.subtype === "task_started")
      .map((line) => stringField(line, "description") ?? "");
    expect(shown).toEqual(["Wakeup in 1s", "Wakeup on cron 25 * * * *"]);
    // agy's own steps are told by these labels, and a stop of such a step is refused as one nothing can cancel.
    expect(shown.filter(isScheduleDescription)).toEqual([]);
  } finally {
    world.stdin.end();
    await world.running;
  }
});

test("Gemini can list its Seatd-owned schedules and cancel one by its id", async () => {
  const world = await openWorld();
  const { bridge, emitted, stdin, wakeups } = world;
  try {
    expect(textOf(await callTool(bridge, "list_schedules", {}))).toContain("No schedule is running.");
    await armSchedule(bridge, "Alpha wakeup");
    await armSchedule(bridge, "Beta wakeup");
    const [alpha, beta] = ownedTaskIds(emitted);
    if (alpha === undefined || beta === undefined) {
      throw new Error("two schedules were not shown to Desktop");
    }
    const listed = textOf(await callTool(bridge, "list_schedules", {}));
    expect(listed).toContain(alpha);
    expect(listed).toContain("Beta wakeup");

    expect(textOf(await callTool(bridge, "cancel_schedule", { id: alpha }))).toContain(
      `Cancelled schedule ${alpha}`,
    );
    expect(emitted).toContainEqual(
      expect.objectContaining(
        wireObject([
          ["subtype", "task_notification"],
          ["task_id", alpha],
          ["status", "stopped"],
        ]),
      ),
    );
    expect(wakeups.size).toBe(1);
    const after = textOf(await callTool(bridge, "list_schedules", {}));
    expect(after).not.toContain(alpha);
    expect(after).toContain(beta);

    expect((await callTool(bridge, "cancel_schedule", { id: alpha })).error).toBeDefined();
  } finally {
    stdin.end();
    await world.running;
  }
});
