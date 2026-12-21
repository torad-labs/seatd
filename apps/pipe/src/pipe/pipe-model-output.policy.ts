/*
 * When a pipe seat's model last wrote, read from the stream-json lines its program writes to Desktop: Claude Code's
 * own, and the translators' for agy and codex, which the launcher relays the same way. A turn's silence counts from
 * the model's last output, from the turn's opening when it has written nothing, or from the end of the tool it waited
 * on, since the model owes the next output from then. Silence is a fact about output, never a verdict: whether the
 * model or a tool is owed the next line is reported beside it, for a watcher to judge.
 *
 * The policy reads each line as the open turn's owner names it, never the line's text, so whether a line is history
 * is decided once, where replays and duplicates are told apart. Model output is an `assistant` line that carries no
 * `error` (Claude Code marks the message of a request its model's API failed with one) or a `stream_event`, a
 * subagent's included: a subagent's model writing is the seat's model at work. A tool result is a user line not marked
 * a replay. History is a line shown again: a replayed or duplicate line, a user echo marked a replay, or a finished
 * turn's result taken back. Everything else is the program's own and moves nothing: a `system` line such as
 * `api_retry`, an API error's message, a `result`, a control request or answer. A program retrying its request to the
 * model for an hour is silent for an hour.
 *
 * A tool is open from the program's own tool use to its result; a subagent's tool uses and results stay inside the
 * subagent. An open tool a subagent's lines have come under is the subagent, whose model owes the output; an open
 * tool none has come under is a tool at work. Lines outside an open turn are read as nothing, as a background
 * subagent's after its turn's `result`.
 *
 * The launcher tells the daemon of edges, never of each line: `quiet` once the turn has been silent for the grace
 * (again when what it waits on changes, or a tool's end moves the silence's start), and `flowing` at the first model
 * output after a `quiet`, or when the turn closes, so no silence is left pending. A turn that keeps writing costs no
 * report at all.
 */

/**
 * One line, as the open turn's owner names it. `under` is the tool use whose subagent wrote it, undefined for the
 * program's own line; `started` and `ended` are the tool uses it starts and ends.
 */
type ModelLine =
  | { readonly kind: "output"; readonly under: string | undefined; readonly started: readonly string[] }
  | { readonly kind: "toolResult"; readonly under: string | undefined; readonly ended: readonly string[] }
  | { readonly kind: "history" }
  | { readonly kind: "other" };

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

/** A turn opened: its silence counts from now, with no tool open. */
function turnOpened(now: number): ModelOutputState {
  return { since: now, cause: "turn", openTools: new Map() };
}

/** The turn closed: no silence is pending. */
function turnClosed(): ModelOutputState {
  return NO_TURN;
}

type WrittenLine = Extract<ModelLine, { readonly kind: "output" | "toolResult" }>;

/**
 * A subagent's line: it marks the tool it came under, and its model's output ends the silence. One under a tool that
 * is not open, as a subagent left at work by an earlier turn writes, says nothing of this turn's model.
 */
function afterSubagentLine(
  state: ModelOutputState,
  options: { readonly line: WrittenLine; readonly under: string; readonly now: number },
): ModelOutputState {
  const { line, under, now } = options;
  if (!state.openTools.has(under)) {
    return state;
  }
  const openTools = new Map(state.openTools);
  openTools.set(under, true);
  if (line.kind === "output") {
    return { since: now, cause: "output", openTools };
  }
  return { ...state, openTools };
}

/** The program's own output: the tool uses it starts open, and it ends the silence. */
function afterOwnOutput(state: ModelOutputState, started: readonly string[], now: number): ModelOutputState {
  const openTools = new Map(state.openTools);
  for (const id of started) {
    openTools.set(id, false);
  }
  return { since: now, cause: "output", openTools };
}

/** The program's own tool results: an open tool's end moves the silence to the model. */
function afterOwnResults(state: ModelOutputState, ended: readonly string[], now: number): ModelOutputState {
  const closing = ended.filter((id) => state.openTools.has(id));
  if (closing.length === 0) {
    return state;
  }
  const openTools = new Map(state.openTools);
  for (const id of closing) {
    openTools.delete(id);
  }
  return { since: now, cause: "toolEnded", openTools };
}

/** The state after one line the program wrote at `now`. History and the program's own lines move nothing. */
function afterLine(state: ModelOutputState, line: ModelLine, now: number): ModelOutputState {
  if (state.since === undefined || line.kind === "history" || line.kind === "other") {
    return state;
  }
  if (line.under !== undefined) {
    return afterSubagentLine(state, { line, under: line.under, now });
  }
  if (line.kind === "output") {
    return afterOwnOutput(state, line.started, now);
  }
  return afterOwnResults(state, line.ended, now);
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

export type { ModelLine, ModelOutputState, ModelReport };
export { afterLine, quietDueAt, reportDue, turnClosed, turnOpened };
