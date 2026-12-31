import type { ActivityRecord } from "#kernel/activity-record.ts";
import type { StatusActivity, StatusActivityObservation, StatusActivityState } from "./status.types.ts";

const DEFAULT_OUTPUT_WINDOW_MS = 2000;

/** How many of the frame's last content rows a program draws a question in (the dialog gate's reach). */
const QUESTION_ROWS = 8;

type Assessment = Pick<StatusActivity, "state" | "source"> & { readonly reason: string };

/** The frame's last content rows, without the empty ones a tall grid leaves under its content. */
function questionRows(frame: string): string {
  const rows = frame.split("\n");
  while (rows.length > 0 && rows.at(-1)?.trim() === "") {
    rows.pop();
  }
  return rows.slice(-QUESTION_ROWS).join("\n");
}

function matchesAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function patternState(
  observation: StatusActivityObservation,
): Exclude<StatusActivityState, "dead" | "unknown"> | undefined {
  const { patterns, frame } = observation;
  if (patterns === undefined || frame === undefined) {
    return undefined;
  }
  // A program hides its busy line and its empty prompt while it asks a question, so either one showing means no
  // question is open. The words of a question are looked for only where the program draws one, at the bottom of the
  // screen: elsewhere they are text the program printed (code, a diff, a quoted message), not a question.
  if (matchesAny(patterns.working, frame)) {
    return "working";
  }
  if (matchesAny(patterns.idle, frame)) {
    return "idle";
  }
  if (matchesAny(patterns.waiting, questionRows(frame))) {
    return "waiting";
  }
  return undefined;
}

function inputAssessment(observation: StatusActivityObservation): Assessment {
  const profileState = patternState(observation);
  let reason = "The kernel reports a terminal input read.";
  if (observation.processes?.terminalInputOrigin === "holder") {
    reason = "The holder confirmed an exclusive input wait on its owned PTY.";
  }
  if (profileState !== "waiting" && observation.processes?.coverage === "scope") {
    let source: Assessment["source"] = "process";
    if (profileState === "idle") {
      source = "profile";
    }
    return { state: "idle", source, reason: `${reason} The complete seat scope is quiet.` };
  }
  return { state: "waiting", source: "process", reason };
}

function freshRecord(
  record: ActivityRecord | undefined,
  observation: StatusActivityObservation,
): ActivityRecord | undefined {
  const startedAt = observation.startedAt ?? observation.openedAt;
  if (
    record !== undefined &&
    startedAt !== undefined &&
    record.at >= startedAt &&
    record.at <= observation.observedAt
  ) {
    return record;
  }
  return undefined;
}

function lifecycleAssessment(observation: StatusActivityObservation): Assessment | undefined {
  const program = freshRecord(observation.program, observation);
  if (program !== undefined) {
    let { state } = program;
    if (patternState(observation) === "waiting") {
      state = "waiting";
    }
    return {
      state,
      source: "profile",
      reason: "The configured live process record reports the program state.",
    };
  }
  const turn = freshRecord(observation.turn, observation);
  if (turn !== undefined && turn.state !== "working") {
    return {
      state: turn.state,
      source: "profile",
      reason: "The configured transcript records a completed or waiting turn.",
    };
  }
  return undefined;
}

function assessmentOf(observation: StatusActivityObservation): Assessment {
  const { processes } = observation;
  const lifecycle = lifecycleAssessment(observation);
  if (lifecycle !== undefined) {
    return lifecycle;
  }
  const turn = freshRecord(observation.turn, observation);
  // Without semantic completion evidence, positive kernel evidence wins over a retained prompt.
  if (processes?.hasRunnable === true || (processes?.cpuDeltaTicks ?? 0) > 0) {
    if (turn?.state === "working") {
      return {
        state: "working",
        source: "profile",
        reason: "The configured transcript records an ongoing turn with active processes.",
      };
    }
    return { state: "working", source: "process", reason: "Owned processes are running or used CPU." };
  }
  if (processes?.hasIoWait === true) {
    return { state: "working", source: "process", reason: "An owned process is waiting for I/O." };
  }
  if (
    processes?.isComplete === true &&
    processes.cpuDeltaTicks === 0 &&
    processes.terminalInputCount > 0 &&
    !processes.hasUnresolvedWaits
  ) {
    return inputAssessment(observation);
  }
  if (turn?.state === "working") {
    return {
      state: "working",
      source: "profile",
      reason: "The configured transcript records an ongoing turn without confirmed input readiness.",
    };
  }
  const outputWindow = observation.patterns?.idleAfterMs ?? DEFAULT_OUTPUT_WINDOW_MS;
  if (
    observation.lastOutputAt !== undefined &&
    observation.observedAt - observation.lastOutputAt < outputWindow
  ) {
    return { state: "working", source: "output", reason: "Recent terminal output." };
  }
  const profileState = patternState(observation);
  if (profileState === "working") {
    return { state: "working", source: "profile", reason: "The configured profile indicates work." };
  }
  return quietAssessmentOf(observation, profileState);
}

function quietAssessmentOf(
  observation: StatusActivityObservation,
  profileState: ReturnType<typeof patternState>,
): Assessment {
  const { processes } = observation;
  if (processes === undefined || !processes.isComplete) {
    return {
      state: "unknown",
      source: "process",
      reason: "The owned process set could not be observed completely.",
    };
  }
  if (processes.cpuDeltaTicks === undefined) {
    return {
      state: "unknown",
      source: "process",
      reason: "A second process sample is needed to measure quiet CPU work.",
    };
  }
  if (processes.hasUnresolvedWaits) {
    return {
      state: "unknown",
      source: "process",
      reason: "A nonterminal process or sibling thread can still be doing I/O; silence is insufficient.",
    };
  }
  if (profileState === "waiting" || profileState === "idle") {
    return {
      state: "unknown",
      source: "process",
      reason: "A retained prompt and quiet CPU do not prove terminal input readiness.",
    };
  }
  return {
    state: "unknown",
    source: "process",
    reason: "No work was observed; sleeping processes do not establish application intent.",
  };
}

/** Silence alone never establishes idleness, including before the first output byte. */
export function activityOf(hasExited: boolean, observation: StatusActivityObservation): StatusActivity {
  let assessed = assessmentOf(observation);
  const { processes } = observation;
  let uncertainties = processes?.uncertainties ?? ["Process observation is unavailable."];
  if (hasExited) {
    assessed = { state: "dead", source: "process", reason: "The seat process exited." };
    uncertainties = [];
  }
  const silentSince = observation.lastOutputAt ?? observation.openedAt ?? observation.startedAt;
  let silenceMs: number | undefined;
  if (!hasExited && silentSince !== undefined) {
    silenceMs = Math.max(0, observation.observedAt - silentSince);
  }
  return {
    state: assessed.state,
    source: assessed.source,
    observedAt: observation.observedAt,
    lastOutputAt: observation.lastOutputAt,
    ...(silenceMs !== undefined && { silenceMs }),
    ...(!hasExited && silentSince !== undefined && { silentSince }),
    evidence: {
      state: assessed.state,
      reason: assessed.reason,
      coverage: processes?.coverage ?? "unknown",
      sampledAt: processes?.sampledAt ?? observation.observedAt,
      processCount: processes?.processCount ?? 0,
      cpuDeltaTicks: processes?.cpuDeltaTicks,
      terminalInputCount: processes?.terminalInputCount ?? 0,
      uncertainties,
    },
  };
}

/**
 * The state `status` reports for an assessed state. Protocol 1 clients know only working, idle, waiting and dead,
 * so an assessment its evidence leaves unknown is reported as working, their conservative fallback, while the
 * evidence keeps the unknown for current tools. `list` shows the same word, so the two never disagree.
 */
export function reportedStateOf(state: StatusActivityState): Exclude<StatusActivityState, "unknown"> {
  if (state === "unknown") {
    return "working";
  }
  return state;
}
