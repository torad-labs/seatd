import type { JsonRecord, JsonValue, SdkMcpManifest } from "./acp.types.ts";
import { numberField, recordField, stringField } from "./acp-json.policy.ts";
import type { AcpMcpServer } from "./acp-mcp-transport.types.ts";
import { parseOwnedCron } from "./acp-owned-cron.policy.ts";
import {
  createOwnedSchedules,
  type OwnedSchedule,
  type OwnedSchedules,
  type OwnedScheduleTiming,
} from "./acp-owned-schedules.service.ts";
import { admitToQueue, withdrawQueuedWhere } from "./acp-scheduler.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { TurnDrawer } from "./acp-turn.service.ts";

const OWNED_SCHEDULE_SERVER = "seatd_owned_schedules";
const SCHEDULE = "schedule";
const LIST_SCHEDULES = "list_schedules";
const CANCEL_SCHEDULE = "cancel_schedule";
const SCHEDULE_ORIGIN = "seatd_schedule";
const MS_PER_SECOND = 1000;
const MCP_INVALID_ARGUMENTS = -32_602;

/** Desktop's mark for a tool the agent holds from its first message; the brief gives such a tool whole. */
const ALWAYS_LOADED = { "anthropic/alwaysLoad": true } as const;

const ownedScheduleManifest: SdkMcpManifest = {
  initializeResult: {
    protocolVersion: "2025-03-26",
    capabilities: { tools: {} },
    serverInfo: { name: OWNED_SCHEDULE_SERVER, version: "1" },
  },
  toolsListResult: {
    tools: [
      {
        name: SCHEDULE,
        _meta: ALWAYS_LOADED,
        description: "Schedule a wakeup of this conversation. Desktop Stop Task cancels the exact schedule.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            delaySeconds: { type: "integer", minimum: 1 },
            cron: { type: "string", description: "Five numeric cron fields in the host's local time zone." },
            maxIterations: { type: "integer", minimum: 1 },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
      },
      {
        name: LIST_SCHEDULES,
        _meta: ALWAYS_LOADED,
        description: "List this conversation's running schedules, each with the id cancel_schedule takes.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      },
      {
        name: CANCEL_SCHEDULE,
        _meta: ALWAYS_LOADED,
        description: "Cancel one running schedule of this conversation by its id.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
      },
    ],
  },
};

function ownedScheduleServerOf(state: AcpSessionState): AcpMcpServer | undefined {
  const { bridge, ownedSchedules } = state;
  if (bridge === undefined || ownedSchedules === undefined) {
    return undefined;
  }
  return {
    name: OWNED_SCHEDULE_SERVER,
    type: "http",
    url: `${bridge.urlPrefix}/${OWNED_SCHEDULE_SERVER}`,
    headers: [{ name: "Authorization", value: `Bearer ${bridge.token}` }],
  };
}

function positiveInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

function timingOf(args: JsonRecord): OwnedScheduleTiming | undefined {
  const cronValue = stringField(args, "cron");
  const delaySeconds = numberField(args, "delaySeconds");
  const maxIterations = numberField(args, "maxIterations");
  if (cronValue !== undefined && args.delaySeconds === undefined) {
    const cron = parseOwnedCron(cronValue);
    if (cron !== undefined && (args.maxIterations === undefined || positiveInteger(maxIterations))) {
      return { kind: "cron", cron, maxIterations };
    }
  } else if (args.cron === undefined && args.maxIterations === undefined && positiveInteger(delaySeconds)) {
    return { kind: "timer", delayMs: delaySeconds * MS_PER_SECOND };
  }
  return undefined;
}

function registerOwnedSchedule(drawer: TurnDrawer, task: OwnedSchedule): void {
  drawer.registerExternalTask({
    taskId: task.id,
    rowId: task.id,
    taskType: "local_bash",
    description: task.description ?? "Scheduled wakeup",
    isBackgrounded: true,
  });
}

function showOwnedSchedules(state: AcpSessionState, drawer: TurnDrawer): void {
  for (const task of state.ownedSchedules?.active() ?? []) {
    registerOwnedSchedule(drawer, task);
  }
}

function makeOwnedSchedule(state: AcpSessionState, args: JsonRecord): OwnedSchedule | undefined {
  const timing = timingOf(args);
  const prompt = stringField(args, "prompt");
  if (timing === undefined || prompt === undefined || prompt.trim().length === 0) {
    return undefined;
  }
  let description = `Wakeup on cron ${stringField(args, "cron") ?? ""}`;
  if (timing.kind === "timer") {
    description = `Wakeup in ${timing.delayMs / MS_PER_SECOND}s`;
  }
  return { id: `seatd-schedule-${state.deps.uuid()}`, prompt, description, timing };
}

function scheduleRejection(id: JsonValue, message: string): JsonRecord {
  return { jsonrpc: "2.0", id, error: { code: MCP_INVALID_ARGUMENTS, message } };
}

function scheduleText(id: JsonValue, text: string): JsonRecord {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } };
}

function armOwnedSchedule(state: AcpSessionState, id: JsonValue, args: JsonRecord): JsonRecord {
  const { live } = state;
  if (live === undefined || state.isClosed) {
    return scheduleRejection(id, "There is no live session for that schedule.");
  }
  const task = makeOwnedSchedule(state, args);
  if (task === undefined || state.ownedSchedules?.arm(task) !== true) {
    return scheduleRejection(id, "Supply a prompt and exactly one valid delay or cron schedule.");
  }
  registerOwnedSchedule(live.drawer, task);
  return scheduleText(id, `Scheduled wakeup ${task.id}.`);
}

function listOwnedSchedules(state: AcpSessionState, id: JsonValue): JsonRecord {
  const lines = (state.ownedSchedules?.active() ?? []).map(
    (task) => `${task.id}: ${task.description ?? "Scheduled wakeup"}; prompt: ${task.prompt}`,
  );
  if (lines.length === 0) {
    return scheduleText(id, "No schedule is running.");
  }
  return scheduleText(id, lines.join("\n"));
}

function cancelOwnedSchedule(state: AcpSessionState, id: JsonValue, args: JsonRecord): JsonRecord {
  const taskId = stringField(args, "id");
  if (taskId === undefined || !stopOwnedSchedule(state, taskId)) {
    return scheduleRejection(id, "No running schedule has that id; list_schedules names the running ones.");
  }
  return scheduleText(id, `Cancelled schedule ${taskId}.`);
}

function handleOwnedScheduleMcp(state: AcpSessionState, request: JsonRecord): JsonRecord | undefined {
  const { id } = request;
  if (id === undefined) {
    return undefined;
  }
  const params = recordField(request, "params");
  const args = recordField(params, "arguments") ?? {};
  if (request.method !== "tools/call") {
    return scheduleRejection(id, "Unknown Seatd schedule tool request.");
  }
  if (params?.name === SCHEDULE) {
    return armOwnedSchedule(state, id, args);
  }
  if (params?.name === LIST_SCHEDULES) {
    return listOwnedSchedules(state, id);
  }
  if (params?.name === CANCEL_SCHEDULE) {
    return cancelOwnedSchedule(state, id, args);
  }
  return scheduleRejection(id, "Unknown Seatd schedule tool request.");
}

function enqueueScheduleWake(state: AcpSessionState, task: OwnedSchedule, iteration: number): void {
  const origin = { kind: SCHEDULE_ORIGIN, taskId: task.id };
  const uuid = state.deps.uuid();
  const content = `Seatd schedule ${task.id} fired (iteration ${iteration}). Saved prompt:\n\n${task.prompt}`;
  admitToQueue(state, {
    kind: "user",
    uuid,
    isQueued: state.isTurnRunning,
    origin,
    line: { type: "user", uuid, origin, message: { role: "user", content } },
  });
  state.kickActions();
}

/** A schedule is the session's own, so it may end while no connection is there to draw it. */
function endOwnedSchedule(state: AcpSessionState, id: string, status: "completed" | "stopped"): void {
  const summary = `Schedule ${status}`;
  state.live?.drawer.completeExternalTask(id, { status, summary });
  state.interaction.endTask({ task: id, outcome: status, summary });
}

function stopOwnedSchedule(state: AcpSessionState, id: string): boolean {
  if (state.ownedSchedules?.stop(id) !== true) {
    return false;
  }
  withdrawQueuedWhere(
    state,
    (action) =>
      action.kind === "user" &&
      action.origin?.kind === SCHEDULE_ORIGIN &&
      stringField(recordField(action.line, "origin"), "taskId") === id,
  );
  endOwnedSchedule(state, id, "stopped");
  return true;
}

function ownedSchedulesOf(state: AcpSessionState): OwnedSchedules | undefined {
  const clock = state.deps.ownedScheduleClock;
  if (clock === undefined) {
    return undefined;
  }
  return createOwnedSchedules(clock, {
    onFire: (task: OwnedSchedule, iteration: number): void => enqueueScheduleWake(state, task, iteration),
    onExpire: (task: OwnedSchedule): void => endOwnedSchedule(state, task.id, "completed"),
  });
}

export {
  handleOwnedScheduleMcp,
  OWNED_SCHEDULE_SERVER,
  ownedScheduleManifest,
  ownedScheduleServerOf,
  ownedSchedulesOf,
  showOwnedSchedules,
  stopOwnedSchedule,
};
