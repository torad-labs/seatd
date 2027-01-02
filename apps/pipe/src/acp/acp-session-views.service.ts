import type { JsonRecord } from "./acp.types.ts";
import type { MemoryFileText } from "./acp-context.types.ts";
import { skillTokensOf } from "./acp-context-usage.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { exportedNameOf, exportedTextOf } from "./acp-export.policy.ts";
import { recordsOfJsonl } from "./acp-handoff.policy.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { agyTaskOf } from "./acp-launch-witness.policy.ts";
import { sessionTranscriptOf } from "./acp-session-commands.service.ts";
import { loadClaudeMemory, ruleFilesOf } from "./acp-session-context.service.ts";
import { loadDiscoveredSkills } from "./acp-session-live.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * What the session holds, shown when Desktop asks: what a background task printed, the conversation as text, and the
 * skills and memory files in use. Each is answered in Claude Code 2.1.358's shape.
 */

const UNNAMED = "";
/** The task names of the rows Desktop asked about: it asks once more after a row's end, when nothing else holds it. */
const asked = new WeakMap<AcpSessionState, Map<string, string>>();

/** The row's task by `agy`'s name for it, `UNNAMED` while it gave none; nothing for a row that runs no command. */
function taskNameOf(state: AcpSessionState, rowId: string): string | undefined {
  const names = asked.get(state) ?? new Map<string, string>();
  asked.set(state, names);
  const drawn = state.live?.drawer.workOfRow(rowId);
  if (drawn?.kind === "subagent") {
    return undefined;
  }
  const carried = state.deps.carriedLaunches?.rowOf(rowId);
  const name = drawn?.alias ?? carried?.task;
  if (name !== undefined) {
    names.set(rowId, name);
    return name;
  }
  const isScheduled = state.ownedSchedules?.active().some(({ id }) => id === rowId) === true;
  if (drawn !== undefined || carried !== undefined || isScheduled) {
    return UNNAMED;
  }
  return names.get(rowId);
}

/** What the row's command printed, as far as `agy` logged it: nothing yet for one it has not let go of. */
async function writeTaskOutput(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const rowId = stringField(request, "task_id");
  if (rowId === undefined) {
    state.deps.writeLine(controlError(requestId, "get_task_output: task_id must be a string"));
    return;
  }
  const task = taskNameOf(state, rowId);
  if (task === undefined) {
    state.deps.writeLine(
      controlError(requestId, "get_task_output: no shell or Monitor task with that task_id in this session"),
    );
    return;
  }
  let printed = { tail: "", bytes: 0 };
  if (task !== UNNAMED) {
    printed = (await state.deps.readAgyTaskLog?.(agyTaskOf(task))) ?? printed;
  }
  if (!state.isClosed) {
    state.deps.writeLine(
      controlOk(
        requestId,
        wireObject([
          ["output", printed.tail],
          ["total_bytes", printed.bytes],
        ]),
      ),
    );
  }
}

async function writeExport(state: AcpSessionState, requestId: string): Promise<void> {
  const records = recordsOfJsonl(await sessionTranscriptOf(state).transcript.readExisting());
  if (!state.isClosed) {
    state.deps.writeLine(
      controlOk(
        requestId,
        wireObject([
          ["text", exportedTextOf(records)],
          ["default_filename", exportedNameOf(records, state.deps.now())],
        ]),
      ),
    );
  }
}

/** The skills found on disk, all of them on: `agy` has no switch for one. */
async function writeSkillsDialog(state: AcpSessionState, requestId: string): Promise<void> {
  await loadDiscoveredSkills(state);
  if (state.isClosed) {
    return;
  }
  const skills = (state.discovered?.commands ?? []).map((skill) =>
    wireObject([
      ["name", skill.name],
      ["display_name", skill.name],
      ["description", skill.description],
      ["source", skill.source ?? "user"],
      ["tokens", skillTokensOf(skill)],
      ["state", "on"],
      ["advertised", true],
      ["handles", {}],
    ]),
  );
  state.deps.writeLine(controlOk(requestId, { skills }));
}

/** Where a file is, from the session's folder or the person's home. */
function shortPathOf(state: AcpSessionState, path: string): string {
  const { cwd, home } = state.deps;
  if (path.startsWith(`${cwd}/`)) {
    return `.${path.slice(cwd.length)}`;
  }
  if (home !== undefined && path.startsWith(`${home}/`)) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

function memoryFileOf(state: AcpSessionState, { path, type }: MemoryFileText): JsonRecord {
  let kind = "project";
  let label = "Project instructions";
  if (type === "User") {
    kind = "user";
    label = "User instructions";
  }
  return { kind, path, label, description: `Saved in ${shortPathOf(state, path)}`, exists: true };
}

/** The memory files `agy` is given and the rule files it loads itself. It keeps no memories of its own. */
async function writeMemoryDialog(state: AcpSessionState, requestId: string): Promise<void> {
  await loadClaudeMemory(state);
  const rules = await ruleFilesOf(state);
  if (state.isClosed) {
    return;
  }
  const off = { enabled: false, toggleable: false, pinned: false, status: "off" };
  const files = [...(state.context.claudeMemory ?? []), ...rules].map((file) => memoryFileOf(state, file));
  state.deps.writeLine(
    controlOk(
      requestId,
      wireObject([
        ["files", files],
        ["folders", []],
        ["memories", []],
        ["auto_memory", off],
        ["auto_dream", { ...off, shown: false, detail: "" }],
      ]),
    ),
  );
}

export { writeExport, writeMemoryDialog, writeSkillsDialog, writeTaskOutput };
