import { isPidAlive, liveMembersOf, outlasting } from "./_acp-job-probe.adapter.ts";
import { isRowShown, questionIn, resultsIn, rowsOf } from "./_acp-stop-frames.ts";
import { agyState, type Session, turnEnd } from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The rest of what a Gemini session does beside its commands, as a product test drives it
 * (`acp-stop-product*.integration.test.ts`): subagents, the session's own schedules, a tool that needs the person's
 * leave, an `agy` that is lost, a clear, and a launcher that is killed. Each is done the way `agy` or Desktop does
 * it, through the stand-in's cues and Desktop's own lines (`_acp-stop-scene.ts`).
 */

const SCHEDULES = "seatd_owned_schedules";
const SCHEDULE_ID = /seatd-schedule-[\da-f-]+/u;

/** A subagent's conversation, as `agy` names it a moment after the spawn. */
interface NamedSubagent {
  readonly step: number;
  readonly conversation: string;
  readonly prompt: string;
}

/** A wakeup `agy` asks the session to schedule. */
interface Wakeup {
  readonly prompt: string;
  readonly delaySeconds: number;
}

/** The subagents a hook told to go no further, by the conversation of each. */
async function cancelsOf(session: Session): Promise<readonly string[]> {
  return arrayField(await agyState(session), "subagents")
    .filter(isJsonRecord)
    .filter((subagent) => subagent.timesStopped !== 0)
    .map((subagent) => stringField(subagent, "conversation") ?? "");
}

/** Every message `agy` was ever given. */
async function promptsOf(session: Session): Promise<readonly string[]> {
  return arrayField(await agyState(session), "messages")
    .filter(isJsonRecord)
    .flatMap((message) => stringField(message, "text") ?? []);
}

/** `agy` makes a call and the person lets it; the step it made it at. */
async function madeCall(
  session: Session,
  call: { readonly callId: string; readonly name: string; readonly args: JsonRecord },
): Promise<number> {
  const agy = await session.world.agy();
  const made = await agy.cue({ cue: "call", ...call });
  if (made.decision !== "allow") {
    throw new Error(`the hook did not allow ${call.callId}: ${JSON.stringify(made)}`);
  }
  return Number(made.step);
}

/** `agy` calls for a subagent, and has not named its conversation: Desktop's row for it, and the call's step. */
async function spawnSubagent(
  session: Session,
  spawn: { readonly callId: string; readonly prompt: string },
): Promise<{ readonly row: string; readonly step: number }> {
  const step = await madeCall(session, {
    callId: spawn.callId,
    name: "invoke_subagent",
    args: wireObject([
      ["Prompt", spawn.prompt],
      ["Role", "Reviewer"],
      ["TypeName", "research"],
    ]),
  });
  await session.world.until({
    what: `a row for ${spawn.callId}`,
    settled: () => rowsOf(session.world.frames, spawn.callId).length > 0,
  });
  return { step, row: rowsOf(session.world.frames, spawn.callId).at(-1) ?? "" };
}

/** The subagent runs, in a conversation `agy` names; it takes its next step when `subagentSteps` says so. */
async function nameSubagent(session: Session, named: NamedSubagent): Promise<void> {
  const agy = await session.world.agy();
  await agy.cue({ cue: "subagent", ...named, isBusy: false });
}

/** The subagent takes its next step, where a hook can tell it to go no further, or says again that it ended. */
async function subagentSteps(session: Session, conversation: string): Promise<void> {
  const agy = await session.world.agy();
  await agy.cue({ cue: "subagentStep", conversation });
}

/** The subagent takes steps until a hook has told it to go no further, and it ended there. */
async function subagentStepsToItsEnd(session: Session, conversation: string): Promise<void> {
  await session.world.until({
    what: `the subagent of ${conversation} told to go no further`,
    settled: async () => {
      await subagentSteps(session, conversation);
      return (await cancelsOf(session)).includes(conversation);
    },
  });
}

/** The model ends the subagent with `agy`'s own tool. */
async function killsSubagent(session: Session, conversation: string): Promise<void> {
  const step = await madeCall(session, {
    callId: "call-kill",
    name: "manage_subagents",
    args: wireObject([
      ["Action", "kill"],
      ["ConversationIds", [conversation]],
    ]),
  });
  const agy = await session.world.agy();
  await agy.cue({ cue: "subagentKilled", conversation });
  const text = "Successfully killed 1 subagent(s) and their descendants.";
  await agy.cue({ cue: "result", step, status: "DONE", text });
}

/** `agy` begins a tool that reads a file, which has come to nothing yet; the call's step. */
async function toolInFlight(session: Session, callId: string): Promise<number> {
  const args = wireObject([["AbsolutePath", `${session.world.root}/project/notes.txt`]]);
  return await madeCall(session, { callId, name: "view_file", args });
}

/** The tool `agy` had in flight at `step` is done. */
async function toolDone(session: Session, step: number): Promise<void> {
  const agy = await session.world.agy();
  await agy.cue({ cue: "result", step, status: "DONE", text: "notes" });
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

/** `agy` calls a command, Desktop asks the person about it, and it is done once they allowed it. */
async function allowedOnce(session: Session, callId: string): Promise<void> {
  const from = session.world.frames.length;
  const args = wireObject([["CommandLine", "git status"]]);
  const step = await madeCall(session, { callId, name: "run_command", args });
  if (questionIn(session.world.frames.slice(from), "can_use_tool") === undefined) {
    throw new Error("the command was allowed and the person was never asked");
  }
  await toolDone(session, step);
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
  const { pid, ppid } = await session.world.agy();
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
  agyDies,
  allowedOnce,
  behindLauncher,
  cancelsOf,
  clear,
  killsSubagent,
  listedSchedules,
  nameSubagent,
  outliving,
  promptsOf,
  schedule,
  spawnSubagent,
  subagentSteps,
  subagentStepsToItsEnd,
  toolDone,
  toolInFlight,
};
