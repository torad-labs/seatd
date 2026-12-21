import { topLevelStringOf } from "./pipe-json-field.policy.ts";

/*
 * When a pipe seat's model last wrote, read from the stream-json lines its program writes to Desktop: Claude Code's
 * own, and the translators' for agy and codex, which the launcher relays the same way. A turn's silence counts from
 * the model's last output, from the turn's opening when it has written nothing, or from the end of the tool it waited
 * on, since the model owes the next output from then. Silence is a fact about output, never a verdict: whether the
 * model or a tool is owed the next line is reported beside it, for a watcher to judge.
 *
 * Model output is an `assistant` line or a `stream_event`, a subagent's included: a subagent's model writing is the
 * seat's model at work. A tool is open from the program's own `tool_use` to its `tool_result`; a subagent's tool uses
 * and results stay inside the subagent. An open tool a subagent's lines have come under is the subagent, whose model
 * owes the output; an open tool none has come under is a tool at work. Nothing else counts: a `result`, a control
 * request or answer, a `system` line. Lines outside an open turn are read as nothing, as a background subagent's after
 * its turn's `result`.
 *
 * The launcher tells the daemon of edges, never of each line: `quiet` once the turn has been silent for the grace
 * (again when what it waits on changes, or a tool's end moves the silence's start), and `flowing` at the first model
 * output after a `quiet`, or when the turn closes, so no silence is left pending. A turn that keeps writing costs no
 * report at all.
 */

const STREAM_EVENT_PREFIX = '{"type":"stream_event"';
const PARENT_FIELD = "parent_tool_use_id";
const OUTPUT_TYPES: ReadonlySet<string> = new Set(["assistant", "stream_event"]);

/** What one line says of the model's output. */
interface ModelLine {
  /** An `assistant` line or a `stream_event`. */
  readonly isOutput: boolean;
  /** The tool use whose subagent wrote the line; undefined for the program's own line. */
  readonly under: string | undefined;
  /** The program's own tool uses the line starts. */
  readonly started: readonly string[];
  /** The program's own tool uses the line ends. */
  readonly ended: readonly string[];
}

/** Who owes the turn its next output once it is silent. */
type WaitingOn = "model" | "tool";

/** What set the start of the silence. */
type QuietCause = "turn" | "output" | "toolEnded";

/** One seat's model output, on the launcher's clock. */
interface ModelOutputState {
  /** When the silence began; undefined while no turn is open. */
  readonly since: number | undefined;
  readonly cause: QuietCause;
  /** The program's open tool uses, each with whether a subagent's lines have come under it. */
  readonly openTools: ReadonlyMap<string, boolean>;
}

/** What the launcher last told, or would tell, the daemon. `since` is on the launcher's clock. */
type ModelReport =
  | { readonly state: "flowing" }
  | {
      readonly state: "quiet";
      readonly since: number;
      readonly waitingOn: WaitingOn;
      readonly openTools: number;
    };

const NO_TURN: ModelOutputState = { since: undefined, cause: "turn", openTools: new Map() };
const FLOWING: ModelReport = { state: "flowing" };
const NOTHING: ModelLine = { isOutput: false, under: undefined, started: [], ended: [] };

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return undefined;
}

/** The string at `field` of a block of the message's content whose `type` is `blockType`, or undefined. */
function blockId(block: unknown, blockType: string, field: string): string | undefined {
  if (isRecord(block) && block.type === blockType) {
    return nonEmpty(block[field]);
  }
  return undefined;
}

/** The string at `field` of each block in the message's content whose `type` is `blockType`. */
function contentIds(record: Readonly<Record<string, unknown>>, blockType: string, field: string): string[] {
  const { message } = record;
  if (!(isRecord(message) && Array.isArray(message.content))) {
    return [];
  }
  const ids: string[] = [];
  for (const block of message.content) {
    const id = blockId(block, blockType, field);
    if (id !== undefined) {
      ids.push(id);
    }
  }
  return ids;
}

function parsedRecord(line: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (isRecord(value)) {
      return value;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

/** Reads one line. A stream event, the bulk of a turn, is read without parsing it whole. */
function modelLineOf(line: string): ModelLine {
  if (line.startsWith(STREAM_EVENT_PREFIX)) {
    return { ...NOTHING, isOutput: true, under: nonEmpty(topLevelStringOf(line, PARENT_FIELD)) };
  }
  const record = parsedRecord(line);
  const type = record?.type;
  if (record === undefined || typeof type !== "string") {
    return NOTHING;
  }
  const under = nonEmpty(record[PARENT_FIELD]);
  if (OUTPUT_TYPES.has(type)) {
    let started: string[] = [];
    if (type === "assistant" && under === undefined) {
      started = contentIds(record, "tool_use", "id");
    }
    return { isOutput: true, under, started, ended: [] };
  }
  if (type === "user" && under === undefined) {
    return { ...NOTHING, ended: contentIds(record, "tool_result", "tool_use_id") };
  }
  return { ...NOTHING, under };
}

/** A turn opened: its silence counts from now, with no tool open. */
function turnOpened(now: number): ModelOutputState {
  return { since: now, cause: "turn", openTools: new Map() };
}

/** The turn closed: no silence is pending. */
function turnClosed(): ModelOutputState {
  return NO_TURN;
}

/** A subagent's line: it marks the tool it came under, and its model's output ends the silence. */
function afterSubagentLine(
  state: ModelOutputState,
  line: ModelLine & { readonly under: string },
  now: number,
): ModelOutputState {
  let { openTools } = state;
  if (openTools.get(line.under) === false) {
    const marked = new Map(openTools);
    marked.set(line.under, true);
    openTools = marked;
  }
  if (line.isOutput) {
    return { since: now, cause: "output", openTools };
  }
  return { ...state, openTools };
}

/** The program's own line: its tool uses open and close, and its output ends the silence. */
function afterOwnLine(state: ModelOutputState, line: ModelLine, now: number): ModelOutputState {
  const ended = line.ended.filter((id) => state.openTools.has(id));
  if (!line.isOutput && line.started.length === 0 && ended.length === 0) {
    return state;
  }
  const openTools = new Map(state.openTools);
  for (const id of line.started) {
    openTools.set(id, false);
  }
  for (const id of ended) {
    openTools.delete(id);
  }
  if (line.isOutput) {
    return { since: now, cause: "output", openTools };
  }
  if (ended.length > 0) {
    return { since: now, cause: "toolEnded", openTools };
  }
  return { ...state, openTools };
}

/** The state after one line the program wrote at `now`. */
function afterLine(state: ModelOutputState, line: ModelLine, now: number): ModelOutputState {
  if (state.since === undefined) {
    return state;
  }
  const { under } = line;
  if (under !== undefined) {
    return afterSubagentLine(state, { ...line, under }, now);
  }
  return afterOwnLine(state, line, now);
}

/** A tool none of a subagent's lines came under is at work; otherwise the model owes the output. */
function waitingOnOf(state: ModelOutputState): WaitingOn {
  for (const hasSubagent of state.openTools.values()) {
    if (!hasSubagent) {
      return "tool";
    }
  }
  return "model";
}

function isSameQuiet(sent: ModelReport | undefined, report: ModelReport): boolean {
  return (
    sent?.state === "quiet" &&
    report.state === "quiet" &&
    sent.since === report.since &&
    sent.waitingOn === report.waitingOn &&
    sent.openTools === report.openTools
  );
}

/**
 * What the daemon is to be told now, given what it was told last; undefined when nothing. Inside the grace only a
 * `quiet` already sent is corrected: model output clears it, and a tool's end or a new turn moves its start.
 */
function reportDue(
  sent: ModelReport | undefined,
  options: { readonly state: ModelOutputState; readonly now: number; readonly graceMs: number },
): ModelReport | undefined {
  const { state, now, graceMs } = options;
  const { since } = state;
  const isWithinGrace = since !== undefined && now - since < graceMs;
  if (since === undefined || (isWithinGrace && state.cause === "output")) {
    if (sent?.state === "quiet") {
      return FLOWING;
    }
    return undefined;
  }
  if (isWithinGrace && sent?.state !== "quiet") {
    return undefined;
  }
  const report: ModelReport = {
    state: "quiet",
    since,
    waitingOn: waitingOnOf(state),
    openTools: state.openTools.size,
  };
  if (isSameQuiet(sent, report)) {
    return undefined;
  }
  return report;
}

/** When the open silence reaches the grace, for the launcher's one timer; undefined while no turn is open. */
function quietDueAt(state: ModelOutputState, graceMs: number): number | undefined {
  if (state.since === undefined) {
    return undefined;
  }
  return state.since + graceMs;
}

export type { ModelOutputState, ModelReport };
export { afterLine, modelLineOf, quietDueAt, reportDue, turnClosed, turnOpened };
