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
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { OWNED_SCHEDULE_SERVER } from "./acp-owned-schedule-mcp.service.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene the tests of Seatd's own schedules share (`acp-owned-schedules.adapter.integration.test.ts`): a
 * session whose schedule clock the test fires, the owned connector's tools called as `agy` calls them, and what
 * the tests read back of the rows Desktop was shown.
 */

const TIME_ZERO = 0;

interface ScheduleWorld {
  readonly agy: FakeAgy;
  readonly emitted: readonly JsonRecord[];
  readonly transcriptLines: readonly string[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  readonly wakeups: ReadonlySet<() => void>;
  readonly bridge: SdkBridgeHandle;
}

/**
 * Opens a session with a clock the test fires. `run` is the bridge session alone, whose frames the `agy` adapter
 * reads, or the whole way to Claude Desktop (`runAgyDesktop`), whose frames Desktop is shown.
 */
async function openWorld(run: typeof runAcpSession = runAcpSession): Promise<ScheduleWorld> {
  const wakeups = new Set<() => void>();
  const agy = createFakeAgy(() => ({ kind: "result", result: ROSTER_RESULT }));
  const harness = createSessionHarness({ agy, argv: [] });
  const stdin = createLineStream();
  let bridge: SdkBridgeHandle | undefined;
  const running = run(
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

async function armSchedule(bridge: SdkBridgeHandle, prompt: string): Promise<void> {
  const reply = await callTool(bridge, "schedule", { delaySeconds: 1, prompt });
  if (reply.result === undefined) {
    throw new Error("the owned scheduler did not accept the test timer");
  }
}

/** A schedule that fires again and again, so that one of its wake-ups can wait while it is still running. */
async function armRepeating(bridge: SdkBridgeHandle, prompt: string): Promise<void> {
  const reply = await callTool(bridge, "schedule", { cron: "25 * * * *", prompt });
  if (reply.result === undefined) {
    throw new Error("the owned scheduler did not accept the test cron");
  }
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

/** The rows of the two schedules Desktop was shown, in the order they were made. */
function twoSchedulesOf(world: ScheduleWorld): readonly [string, string] {
  const [first, second] = ownedTaskIds(world.emitted);
  if (first === undefined || second === undefined) {
    throw new Error("two schedules were not shown to Desktop");
  }
  return [first, second];
}

/** The rows Desktop was told were stopped, in order. */
function stoppedRowsOf(world: ScheduleWorld): readonly unknown[] {
  return world.emitted
    .filter((line) => line.subtype === "task_notification" && line.status === "stopped")
    .map((line) => line.task_id);
}

/** Desktop's Stop of a row, and its answer. */
async function stopRow(world: ScheduleWorld, row: string): Promise<JsonRecord | undefined> {
  const request = wireObject([
    ["subtype", "stop_task"],
    ["task_id", row],
  ]);
  world.stdin.push(controlLine(`stop-${row}`, request));
  await waitUntil(() => findControlReply(world.emitted, `stop-${row}`) !== undefined);
  return findControlReply(world.emitted, `stop-${row}`);
}

/** The id of the card Desktop was asked for leave on, once it is open. */
async function openCardOf(world: ScheduleWorld): Promise<string> {
  const card = (): JsonRecord | undefined =>
    world.emitted.find((line) => recordField(line, "request")?.subtype === "can_use_tool");
  await waitUntil(() => card() !== undefined);
  return stringField(card(), "request_id") ?? "";
}

export type { ScheduleWorld };
export { armRepeating, armSchedule, callTool, openCardOf, openWorld, stoppedRowsOf, stopRow, twoSchedulesOf };
