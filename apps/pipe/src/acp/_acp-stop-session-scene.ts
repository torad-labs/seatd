import { isPidAlive, liveMembersOf, outlasting } from "./_acp-job-probe.adapter.ts";
import type { StopReply } from "./_acp-stop-frames.ts";
import { isRowShown, questionIn, resultsIn, rowsOf } from "./_acp-stop-frames.ts";
import { agyState, emit, type Session, stop, stopReply, turnEnd } from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The rest of what a Gemini session does beside its commands, as a product test drives it
 * (`acp-stop-product*.integration.test.ts`): subagents, the session's own schedules, a tool that needs the person's
 * leave, an `agy` that is lost, a clear, and a launcher that is killed. Each is done the way `agy` or Desktop does
 * it, through the stand-in's cues and Desktop's own lines (`_acp-stop-scene.ts`).
 */

const SCHEDULES = "seatd_owned_schedules";
const SCHEDULE_ID = /seatd-schedule-[\da-f-]+/u;
const ALLOW_ONCE = "allow-once";

/** A subagent's conversation, as `agy` names it a moment after the spawn. */
interface NamedSubagent {
  readonly callId: string;
  readonly conversationId: string;
  readonly prompt: string;
}

/** A wakeup `agy` asks the session to schedule. */
interface Wakeup {
  readonly prompt: string;
  readonly delaySeconds: number;
}

/** Every `session/cancel` `agy` was sent, by the conversation it names. */
async function cancelsOf(session: Session): Promise<readonly string[]> {
  return arrayField(await agyState(session), "requests")
    .filter(isJsonRecord)
    .filter((request) => request.method === "session/cancel")
    .map((request) => stringField(recordField(request, "params"), "sessionId") ?? "");
}

/** Every prompt `agy` was ever given, held or ended, but for the session's setup notice. */
async function promptsOf(session: Session): Promise<readonly string[]> {
  return arrayField(await agyState(session), "prompts")
    .filter(isJsonRecord)
    .filter((prompt) => prompt.isNotice !== true)
    .flatMap((prompt) => stringField(prompt, "text") ?? []);
}

/** `agy` starts a subagent, as it tells the session over ACP; Desktop's row for it. */
async function spawnSubagent(
  session: Session,
  spawn: { readonly callId: string; readonly prompt: string },
): Promise<string> {
  await emit(session, {
    sessionUpdate: "tool_call",
    toolCallId: spawn.callId,
    name: "invoke_subagent",
    title: "Reviewer",
    kind: "other",
    rawInput: wireObject([
      ["Prompt", spawn.prompt],
      ["Role", "Reviewer"],
      ["TypeName", "research"],
    ]),
  });
  await session.world.until({
    what: `a row for ${spawn.callId}`,
    settled: () => rowsOf(session.world.frames, spawn.callId).length > 0,
  });
  return rowsOf(session.world.frames, spawn.callId).at(-1) ?? "";
}

/** `agy` names the conversation the subagent runs in, with the transcript it has begun for it. */
async function nameSubagent(session: Session, named: NamedSubagent): Promise<void> {
  const agy = await session.world.agy();
  const record = wireObject([
    ["step_index", 0],
    ["type", "USER_INPUT"],
    ["content", named.prompt],
  ]);
  await agy.cue({ cue: "transcript", sessionId: named.conversationId, record });
  await emit(session, {
    sessionUpdate: "tool_call_update",
    toolCallId: named.callId,
    status: "in_progress",
    rawOutput: { conversationId: named.conversationId },
  });
}

/**
 * The answer to a Stop pressed on a subagent before `agy` had named its conversation, now that it has. When the
 * wait for the name was given up and said so, the Stop is pressed again.
 */
async function stopOnceKnown(
  session: Session,
  pressed: { readonly row: string; readonly requestId: string },
): Promise<StopReply> {
  const reply = await stopReply(session, pressed.requestId);
  if (reply.kind === "refused") {
    return await stop(session, pressed.row);
  }
  return reply;
}

/** `agy` begins a tool that reads a file and has not answered it yet. */
async function toolInFlight(session: Session, callId: string): Promise<void> {
  await emit(session, {
    sessionUpdate: "tool_call",
    toolCallId: callId,
    name: "view_file",
    title: "Read notes.txt",
    kind: "read",
    status: "in_progress",
    rawInput: wireObject([["AbsolutePath", `${session.world.root}/project/notes.txt`]]),
  });
}

/** `agy` answers the tool it had in flight. */
async function toolDone(session: Session, callId: string): Promise<void> {
  await emit(session, {
    sessionUpdate: "tool_call_update",
    toolCallId: callId,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "notes" } }],
  });
}

/** What `agy` is answered when it calls one of the session's own schedule tools, as text. */
async function scheduleTool(
  session: Session,
  call: { readonly name: string; readonly args: JsonRecord },
): Promise<string> {
  const agy = await session.world.agy();
  const params = { name: call.name, arguments: call.args };
  return JSON.stringify(await agy.cue({ cue: "mcp", server: SCHEDULES, method: "tools/call", params }));
}

/** The session's running schedules, as its own tool lists them to `agy`. */
async function listedSchedules(session: Session): Promise<string> {
  return await scheduleTool(session, { name: "list_schedules", args: {} });
}

/** `agy` schedules a wakeup with the session's own tool; the schedule's id, which is Desktop's row for it. */
async function schedule(session: Session, wakeup: Wakeup): Promise<string> {
  const answered = await scheduleTool(session, { name: "schedule", args: { ...wakeup } });
  const id = SCHEDULE_ID.exec(answered)?.[0];
  if (id === undefined) {
    throw new Error(`no schedule was made: ${answered}`);
  }
  await session.world.until({ what: `a row for ${id}`, settled: () => isRowShown(session.world.frames, id) });
  return id;
}

/** `agy` asks leave for a tool and the person allows it once in Desktop; what `agy` is answered. */
async function allowOnce(session: Session, callId: string): Promise<string> {
  const agy = await session.world.agy();
  const toolCall = {
    toolCallId: callId,
    title: "Run git status",
    kind: "execute",
    rawInput: { command: "git status" },
  };
  const options = [{ optionId: ALLOW_ONCE, name: "Allow", kind: "allow_once" }];
  const from = session.world.frames.length;
  const asked = agy.cue({ cue: "ask", method: "session/request_permission", params: { toolCall, options } });
  const question = await session.world.frame({
    what: "Desktop's permission question",
    from,
    wanted: (frame: JsonRecord): boolean => questionIn([frame], "can_use_tool") !== undefined,
  });
  const input = recordField(recordField(question, "request"), "input") ?? {};
  session.world.send(
    wireObject([
      ["type", "control_response"],
      [
        "response",
        wireObject([
          ["subtype", "success"],
          ["request_id", stringField(question, "request_id") ?? ""],
          ["response", { behavior: "allow", updatedInput: input }],
        ]),
      ],
    ]),
  );
  return JSON.stringify(await asked);
}

/** `agy` ends, as a crash ends it; the session's next message finds another. */
async function agyDies(session: Session): Promise<void> {
  const agy = await session.world.agy();
  await agy.cue({ cue: "exit", code: 1 });
  await session.world.until({ what: "agy gone", settled: () => !isPidAlive(agy.pid) });
}

/** The person types `/clear`: Desktop is told a new conversation began, on an `agy` of its own. */
async function clear(session: Session): Promise<void> {
  const before = resultsIn(session.world.frames);
  const agys = session.world.agyCount();
  session.world.send(
    wireObject([
      ["type", "user"],
      ["uuid", crypto.randomUUID()],
      ["session_id", ""],
      ["parent_tool_use_id", null],
      ["origin", { kind: "human" }],
      ["message", { role: "user", content: "/clear" }],
    ]),
  );
  await turnEnd(session, before);
  await session.world.until({
    what: "the new conversation's agy",
    settled: () => session.world.agyCount() > agys,
  });
}

/**
 * What the launcher started and runs behind it now, each by its pid and by what it is: `agy` by its own word, the
 * translator as the process that started `agy`, and whatever else is in the launcher's group. The jobs lead groups
 * of their own and are not among them.
 */
async function behindLauncher(session: Session): Promise<ReadonlyMap<number, string>> {
  const { launcherPid } = session.world;
  const behind = new Map<number, string>();
  for (const pid of liveMembersOf(launcherPid)) {
    if (pid !== launcherPid) {
      behind.set(pid, `process ${pid} of the launcher's group`);
    }
  }
  const { pid, ppid } = await agyState(session);
  if (typeof pid !== "number" || typeof ppid !== "number") {
    throw new Error("agy did not say which process it is and which started it");
  }
  if (ppid !== launcherPid) {
    behind.set(ppid, "the translator");
  }
  behind.set(pid, "agy");
  return behind;
}

/** Which of them still run once `boundMs` has passed, by what they are; none, as soon as none does. */
async function outliving(behind: ReadonlyMap<number, string>, boundMs: number): Promise<readonly string[]> {
  const left = await outlasting([...behind.keys()], boundMs);
  return left.map((pid) => behind.get(pid) ?? `process ${pid}`);
}

export {
  ALLOW_ONCE,
  agyDies,
  allowOnce,
  behindLauncher,
  cancelsOf,
  clear,
  listedSchedules,
  nameSubagent,
  outliving,
  promptsOf,
  schedule,
  spawnSubagent,
  stopOnceKnown,
  toolDone,
  toolInFlight,
};
