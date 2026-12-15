import { resultOf, type Trace } from "./_acp-model-trace.ts";
import { closeAndSettle, settle } from "./_acp-model-world.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import { applyOp, startModelRun } from "./_acp-session-model.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * Runs one sequence of operations through the session and names the violations it shows, and the violations known
 * and judged. An exception excuses its violation only in the state its condition names, read from the run's trace;
 * the same violation anywhere else still fails. Its verdict is `intended` with the reason the code or the protocol
 * gives, or `defect`: a known fault, excused here only so the model can keep checking everything else.
 */

interface Exception {
  readonly invariant: Invariant;
  readonly subject: string;
  readonly verdict: "intended" | "defect";
  readonly why: string;
  /** The translator's functions that decide it. */
  readonly cite: string;
  /** The state of the run in which the violation is the known one. */
  holdsIn(trace: Trace): boolean;
  /** The shortest sequence that shows it; a test checks it still does. */
  readonly minimal: readonly ModelOp[];
}

/** Where the last `result` Desktop got sits in the trace, when it names no message: a turn `agy` began itself. */
function lastSelfTurnResult(trace: Trace): number | undefined {
  let last: { readonly at: number; readonly uuid: string | null } | undefined;
  for (const [at, event] of trace.entries()) {
    if (event.kind === "frame") {
      const result = resultOf(event.line);
      if (result !== undefined) {
        last = { at, uuid: result.uuid };
      }
    }
  }
  if (last?.uuid !== null) {
    return undefined;
  }
  return last.at;
}

/** What Desktop or `agy` does that would end a turn `agy` began itself, or start another. */
const ACTS: ReadonlySet<string> = new Set(["user", "control", "card_answer", "said", "ask", "prompt"]);

/**
 * A turn `agy` began itself was still open when Desktop's input closed, and the session's own close ended it: the
 * last result Desktop got names no message, came after the input closed, and nothing acted in between.
 */
function isSelfTurnClosedAtEnd(trace: Trace): boolean {
  const closedAt = trace.findIndex((event) => event.kind === "input_closed");
  const resultAt = lastSelfTurnResult(trace);
  if (closedAt < 0 || resultAt === undefined || resultAt < closedAt) {
    return false;
  }
  return !trace.slice(closedAt, resultAt).some((event) => event.kind === "exited" || ACTS.has(event.kind));
}

/** What starts a turn: Desktop's message, or `agy` at work. Controls are left out (see below). */
const TURN_STARTS: ReadonlySet<string> = new Set(["user", "said", "ask", "prompt"]);

/**
 * A turn `agy` began itself was ended by `agy` exiting, and no turn ran after it: the last result Desktop got names
 * no message, `agy` exited just before it, and no message was sent nor anything said or asked from then on. Desktop
 * controls may follow: whether one runs the action runner (a queued one does, `interrupt` does not) is the
 * translator's detail, and a regression there still shows in every run whose drain no turn of `agy`'s held.
 */
function isSelfTurnClosedByExit(trace: Trace): boolean {
  const resultAt = lastSelfTurnResult(trace);
  if (resultAt === undefined) {
    return false;
  }
  const exitAt = trace.slice(0, resultAt).findLastIndex((event) => event.kind === "exited");
  const isEndedByExit = exitAt >= 0 && !trace.slice(exitAt, resultAt).some((event) => ACTS.has(event.kind));
  return isEndedByExit && !trace.slice(exitAt).some((event) => TURN_STARTS.has(event.kind));
}

/**
 * `agy` exited before answering a turn into which a message had been steered, and the turn's opening message was
 * sent again to the next `agy` while the steered one was not.
 */
function isSteerLostToRelaunch(trace: Trace): boolean {
  const exited = new Set<number>();
  const endings = new Map<number, string>();
  const prompts: {
    readonly launch: number;
    readonly prompt: number;
    readonly message: string | undefined;
  }[] = [];
  for (const event of trace) {
    if (event.kind === "exited") {
      exited.add(event.launch);
    } else if (event.kind === "prompt_end") {
      endings.set(event.prompt, event.ending);
    } else if (event.kind === "prompt") {
      prompts.push(event);
    }
  }
  const lost = prompts.filter(
    (prompt) =>
      exited.has(prompt.launch) &&
      endings.get(prompt.prompt) === "ended" &&
      !prompts.some((later) => later.message === prompt.message && later.prompt > prompt.prompt),
  );
  return lost.some((steered) =>
    prompts.some(
      (opener) =>
        opener.launch === steered.launch &&
        opener.prompt < steered.prompt &&
        prompts.some((resent) => resent.message === opener.message && resent.launch > steered.launch),
    ),
  );
}

const REVIVE_CITE = "executePromptTurn, canReviveEndedPrompt, reviveAndResendPrompt, submitSteer";

const EXCEPTIONS: readonly Exception[] = [
  {
    invariant: "a message agy lost is sent again, or its turn's result says it failed",
    subject: "a message steered into the turn",
    verdict: "defect",
    why:
      "When agy ends before answering a turn that drew nothing, the translator sends the turn's opening message to " +
      "the next agy (reviveAndResendPrompt) but not the messages steered into that turn (steerQueuedUser), whose " +
      "prompts ended with the old agy. Desktop was shown them, and the turn ends with a success result: they are " +
      "dropped without a word. Known and unowned.",
    cite: REVIVE_CITE,
    holdsIn: isSteerLostToRelaunch,
    minimal: [{ kind: "user" }, { kind: "user" }, { kind: "exit" }],
  },
  {
    invariant: "a message reaches agy again only after agy refused or lost it",
    subject: "after agy took its earlier prompt",
    verdict: "defect",
    why:
      "The same revive, when agy had already answered the turn's opening message and only a steered prompt was " +
      "open when it ended: the opening message is given to the next agy a second time, so agy runs it twice, while " +
      "the steered message it never answered is dropped. Known and unowned.",
    cite: REVIVE_CITE,
    holdsIn: isSteerLostToRelaunch,
    minimal: [{ kind: "user" }, { kind: "user" }, { kind: "finish", end: "end_turn" }, { kind: "exit" }],
  },
  {
    invariant: "a Desktop control request is answered by the end",
    subject: "seatd_drain_before_replace",
    verdict: "defect",
    why:
      "A drain is held while a turn agy began itself is open (createActionDrain answers drains only when none is). " +
      "When Desktop's input closes with such a turn open, closeAcpSession ends the turn but never answers or " +
      "refuses the held drain: the launcher's question is dropped unanswered. Known and unowned; to be fixed " +
      "where the session closes, not here.",
    cite: "createActionDrain, answerDrains, closeAcpSession",
    holdsIn: isSelfTurnClosedAtEnd,
    minimal: [
      { kind: "initialize" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "drain", canInterrupt: false },
    ],
  },
  {
    invariant: "a Desktop control request is answered by the end",
    subject: "seatd_drain_before_replace",
    verdict: "defect",
    why:
      "The same held drain, when agy exits during a turn it began itself: detachDeadAcpSession ends the turn " +
      "without running the action runner again (closeSelfTurn with shouldKick false), and nothing else answers the " +
      "drain, so it stays held until some later action runs, or for good. Known and unowned.",
    cite: "detachDeadAcpSession, detachLiveWakeup, closeSelfTurn, answerDrains",
    holdsIn: isSelfTurnClosedByExit,
    minimal: [
      { kind: "initialize" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "drain", canInterrupt: false },
      { kind: "exit" },
    ],
  },
];

function nameOf(violation: Violation): string {
  return `${violation.invariant}: ${violation.subject}`;
}

/** Every violation over `ops`, once each, after every operation and at the end, with the run's trace. */
async function runModel(
  ops: readonly ModelOp[],
): Promise<{ readonly violations: readonly Violation[]; readonly trace: Trace }> {
  const run = startModelRun();
  const seen = new Map<string, Violation>();
  const note = (found: readonly Violation[]): void => {
    for (const violation of found) {
      seen.set(nameOf(violation), violation);
    }
  };
  for (const op of ops) {
    applyOp(run, op);
    await settle(run.world);
    note(violationsOf(run.world.trace, { isEnd: false }));
  }
  run.world.trace.push({ kind: "ops_end" });
  await closeAndSettle(run.world);
  note(violationsOf(run.world.trace, { isEnd: true }));
  return { violations: [...seen.values()], trace: run.world.trace };
}

function isExcepted(violation: Violation, trace: Trace): boolean {
  return EXCEPTIONS.some(
    (exception) =>
      exception.invariant === violation.invariant &&
      exception.subject === violation.subject &&
      exception.holdsIn(trace),
  );
}

/** The violations no exception excuses, by name. */
function unexcused(found: { readonly violations: readonly Violation[]; readonly trace: Trace }): string[] {
  return found.violations.filter((violation) => !isExcepted(violation, found.trace)).map(nameOf);
}

export type { Exception };
export { EXCEPTIONS, nameOf, runModel, unexcused };
