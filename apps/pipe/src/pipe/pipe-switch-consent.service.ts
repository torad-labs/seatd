import { modelOfControlLine } from "./pipe-model-switch.policy.ts";
import type { SwitchConsent, SwitchState } from "./pipe-model-switch-swap.types.ts";
import { type ChangeQuestion, type RunningNames, waitingWords } from "./pipe-switch-consent.policy.ts";

/*
 * Replacing the program for another model or a clear ends the background commands and subagents it still runs. So
 * with such work running the change waits for it to end, and the person is asked whether to end it and make the change
 * now. The answer "now" is for the work the question named: with other work running since, they are asked again. Any
 * other answer waits, and a change that waited ends no turn either (`pipe-model-switch-wait.service.ts`). Nothing
 * running, nothing is asked. A change nobody picked, a model another session asked for late, waits unasked.
 */

type ConsentState = Pick<SwitchState, "consent" | "openTurn" | "passedOver" | "work">;

const PICKED_SINCE =
  "The model was not changed: another choice was made before what the program runs had ended.";

function runningIn(state: ConsentState): RunningNames {
  return state.work?.running() ?? new Map<string, string>();
}

function isAllNamed(running: RunningNames, named: ReadonlySet<string>): boolean {
  return [...running.keys()].every((work) => named.has(work));
}

/** Whether the change may be made now: nothing runs that the person did not agree to end. */
function isAgreed(consent: SwitchConsent, running: RunningNames): boolean {
  return running.size === 0 || (consent.answer === "now" && isAllNamed(running, consent.named));
}

function withdrawQuestion(consent: SwitchConsent): void {
  consent.withdraw?.();
  consent.withdraw = undefined;
}

function isAsked(consent: SwitchConsent, running: RunningNames): boolean {
  if (consent.answer === "wait" || consent.answer === "unanswered") {
    return true;
  }
  return consent.withdraw !== undefined && isAllNamed(running, consent.named);
}

/** Asks about what runs now, unless the person was asked about all of it; with nothing to ask the question goes. */
function putQuestion(state: ConsentState, consent: SwitchConsent): void {
  const running = runningIn(state);
  if (isAgreed(consent, running)) {
    withdrawQuestion(consent);
    return;
  }
  if (consent.questionOf === undefined || isAsked(consent, running)) {
    return;
  }
  withdrawQuestion(consent);
  consent.answer = undefined;
  consent.named = new Set(running.keys());
  const question = consent.questionOf(running);
  consent.withdraw = state.work?.ask(question, (picked) => {
    consent.withdraw = undefined;
    consent.answer = "wait";
    if (picked.includes(question.now)) {
      consent.answer = "now";
    }
    lookAgain(state);
  });
}

/** What the program runs, or what the person answered, has changed: the held change is asked about again, or let go. */
function lookAgain(state: ConsentState): void {
  const { consent } = state;
  if (consent?.held === undefined) {
    return;
  }
  putQuestion(state, consent);
  if (isAgreed(consent, runningIn(state))) {
    consent.held.resolve();
    consent.held = undefined;
  }
}

/**
 * What the change `line` waits for while the program runs work it would end; undefined once it may be made.
 * `questionOf` words the question, and is absent for a change nobody picked.
 */
function heldForWork(
  state: ConsentState,
  line: string,
  questionOf: ((running: RunningNames) => ChangeQuestion) | undefined,
): { readonly later: Promise<void> } | undefined {
  if (state.consent?.line !== line) {
    if (questionOf !== undefined && runningIn(state).size === 0) {
      return undefined;
    }
    state.consent = {
      line,
      questionOf,
      named: new Set(),
      answer: undefined,
      withdraw: undefined,
      held: undefined,
    };
  }
  const { consent } = state;
  putQuestion(state, consent);
  if (isAgreed(consent, runningIn(state))) {
    return undefined;
  }
  consent.held = Promise.withResolvers<void>();
  return { later: consent.held.promise };
}

/** Whether the change `line` may stop a running turn: a person's pick may, unless it waited for work to end. */
function canInterruptFor(state: ConsentState, line: string): boolean {
  return state.consent?.line !== line || state.consent.answer === "now";
}

/** The change `line` is made, dropped, or can no longer be: nothing more is asked about it. */
function endConsent(state: ConsentState, line: string): void {
  if (state.consent?.line === line) {
    withdrawQuestion(state.consent);
    state.consent = undefined;
  }
}

/** A clear typed while a model switch waits runs first: the switch is decided again after it. */
function giveWay(state: ConsentState, line: string): void {
  const { consent } = state;
  if (consent !== undefined && consent.line !== line) {
    withdrawQuestion(consent);
    state.consent = undefined;
    consent.held?.resolve();
  }
}

/**
 * A model picked in `line` while another switch waits takes its place: Desktop is told that one was not made. For the
 * same model picked again the question stands, and comes back if the person had chosen to wait.
 */
function passOver(state: ConsentState, line: string): void {
  const { consent } = state;
  if (consent === undefined || consent.line === line) {
    return;
  }
  const { line: earlier } = consent;
  state.openTurn?.rejectControl(earlier, PICKED_SINCE);
  state.passedOver.add(earlier);
  if (consent.questionOf === undefined || modelOfControlLine(earlier) !== modelOfControlLine(line)) {
    giveWay(state, line);
    return;
  }
  consent.held?.resolve();
  consent.held = undefined;
  consent.line = line;
  askAgain(consent);
}

/** Forgets an answer that leaves the change waiting, so the question comes back; "now" stays given. */
function askAgain(consent: SwitchConsent): void {
  if (consent.answer !== "now") {
    consent.answer = undefined;
  }
}

/** Something now waits behind the held change: the person is asked again if a Stop took the question away, and, for another change, if they chose to wait. */
function askForWaiting(state: ConsentState, waiting: "message" | "change"): void {
  const { consent } = state;
  if (consent === undefined) {
    return;
  }
  if (waiting === "change" || consent.answer === "unanswered") {
    askAgain(consent);
  }
  lookAgain(state);
}

/** What the held change waits for, for a caller whose request it holds up; undefined while none is held. */
function heldChangeWords(state: ConsentState): string | undefined {
  const { consent } = state;
  if (consent?.held === undefined) {
    return undefined;
  }
  return waitingWords(runningIn(state), consent.withdraw !== undefined);
}

/** A Stop takes the open question away. The change goes on waiting, and nothing is ended. */
function leaveUnanswered(state: ConsentState): void {
  const { consent } = state;
  if (consent?.withdraw !== undefined) {
    withdrawQuestion(consent);
    consent.answer = "unanswered";
  }
}

export {
  askForWaiting,
  canInterruptFor,
  endConsent,
  giveWay,
  heldChangeWords,
  heldForWork,
  leaveUnanswered,
  lookAgain,
  passOver,
};
