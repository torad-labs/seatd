import {
  isAgentWorkFrame,
  type PromptEnding,
  resultOf,
  type Trace,
  type TraceEvent,
  withdrawnOf,
} from "./_acp-model-trace.ts";
import { startFailureCounter } from "./_acp-session-config-opens.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { outcomeViolations, type Turn } from "./_acp-session-outcome-checks.ts";
import { createStopLedger, type StopLedger } from "./_acp-session-stop-checks.ts";
import { textViolations } from "./_acp-session-text-checks.ts";

/*
 * The data-flow invariants of the session model: what Desktop sends reaches `agy`, and what `agy` says reaches
 * Desktop. Most are stated from Desktop's side, what the person must see, and hold whatever the translator does:
 * - every message Desktop sends reaches `agy` unless Desktop withdrew it (`cancel_async_message` answered
 *   `cancelled: true`) or was told by an error result that it could not run, and a withdrawn one never does;
 * - messages first reach `agy` in the order Desktop sent them, and every prompt carries a message Desktop sent;
 * - Desktop is told a message could not run, by an error result of its own outside a turn, only when `agy` could not
 *   be started since the message was sent. An `agy` that refused the model it was opened with did not start: the open
 *   fails on it (`applyInitialConfig`), as it would on a missing binary, and neither did one that exited before
 *   answering its open;
 * - a Stop while no Desktop turn is open reaches the messages `agy` has not been given: each may be answered, once,
 *   as stopped, and must be when nothing of `agy`'s runs, and is then never given to `agy`; a Stop while one is open
 *   ends it, its message not given again and its result saying stopped (`_acp-session-stop-checks.ts`);
 * - a turn's result comes only once `agy` has answered every prompt of the turn: a person is not shown a finished
 *   turn while `agy` still holds one of its messages. Production has one exception, a turn ended at `agy`'s reply
 *   while background work holds its prompt (`endTurnAtReply`); it needs `agy`'s transcript, which the model does not
 *   have, so it cannot occur here;
 * - work Desktop was shown is not run a second time without a word: a message `agy` was lost holding is given to
 *   the next `agy` only when nothing of its turn's work had reached Desktop (`isAgentWorkFrame`); otherwise the
 *   turn must say it failed, which the outcome rules hold;
 * - each turn's result says whether its messages were done (`_acp-session-outcome-checks.ts`);
 * - each text chunk `agy` streams reaches Desktop once, in the order `agy` said them (`_acp-session-text-checks.ts`).
 * Two restate the translator, because Desktop's contract and recorded session say nothing either way:
 * - a message reaches `agy` again only after `agy` refused or lost its prompt (`retireSteer`,
 *   `reviveAndResendPrompt`): any other resend has `agy` run it twice;
 * - a Desktop turn ends with one `result` naming the message that opened it (`user_message_uuid`), however many
 *   messages were steered into it, and a turn `agy` began itself with one naming none. The recorded session never
 *   sends a message mid-turn. This pins the translator's behavior, believed right because a steered message is shown
 *   to Desktop inside the running turn (`showSteered`) and Desktop sees the session go from running to idle once per
 *   result, as it does in the recorded session.
 */

/** Endings after which a message may be given to `agy` again. */
const RESENDABLE: ReadonlySet<PromptEnding | undefined> = new Set(["refused", "ended"]);

interface FlowState {
  readonly sent: string[];
  readonly withdrawn: Set<string>;
  /** Each message's prompts, in order. */
  readonly prompts: Map<string, number[]>;
  readonly endings: Map<number, PromptEnding>;
  /** Messages Desktop was told by an error result of their own could not run, `agy` not holding them. */
  readonly reported: Set<string>;
  /** How many times `agy` had failed to start when each message was sent. */
  readonly failuresAtSend: Map<string, number>;
  startFailures: number;
  /** Counts the times `agy` could not be started, as Desktop sees it (`startFailureCounter`). */
  countStartFailures(event: TraceEvent): number;
  readonly turns: Turn[];
  readonly turnOfPrompt: Map<number, Turn>;
  /** Prompts `agy` was lost holding after their turn's work had reached Desktop. */
  readonly lostAfterWork: Set<number>;
  open: Turn | undefined;
  readonly stops: StopLedger;
  readonly found: Violation[];
}

function isAccounted(state: FlowState, message: string): boolean {
  return (
    state.prompts.has(message) ||
    state.withdrawn.has(message) ||
    state.reported.has(message) ||
    state.stops.stopped.has(message)
  );
}

function checkFirstDelivery(state: FlowState, message: string): void {
  const before = state.sent.slice(0, state.sent.indexOf(message));
  if (before.some((earlier) => !isAccounted(state, earlier))) {
    state.found.push({
      invariant: "messages first reach agy in the order Desktop sent them",
      subject: "a message overtook one sent before it",
      about: message,
    });
  }
}

function checkResend(state: FlowState, message: string, earlier: number): void {
  const ending = state.endings.get(earlier);
  if (state.lostAfterWork.has(earlier)) {
    state.found.push({
      invariant:
        "a message agy was lost holding is given again only if none of its turn's work reached Desktop",
      subject: "a message given to agy again after Desktop was shown its turn's work",
      about: message,
    });
  }
  if (!RESENDABLE.has(ending)) {
    let subject = "while agy still held its earlier prompt";
    if (ending !== undefined) {
      subject = "after agy took its earlier prompt";
    }
    state.found.push({
      invariant: "a message reaches agy again only after agy refused or lost it",
      subject,
      about: message,
    });
  }
}

function onPrompt(state: FlowState, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  const { message } = event;
  if (message === undefined || !state.sent.includes(message)) {
    state.found.push({
      invariant: "every prompt agy is given carries a message Desktop sent",
      subject: "a prompt carrying no message of Desktop's",
      about: message,
    });
    return;
  }
  if (state.withdrawn.has(message)) {
    state.found.push({
      invariant: "a withdrawn message never reaches agy",
      subject: "a withdrawn message",
      about: message,
    });
  }
  state.found.push(...state.stops.promptViolations(message));
  const earlier = state.prompts.get(message) ?? [];
  const last = earlier.at(-1);
  if (last === undefined) {
    checkFirstDelivery(state, message);
  } else {
    checkResend(state, message, last);
  }
  state.prompts.set(message, [...earlier, event.prompt]);
  if (state.open === undefined) {
    state.open = { opener: message, prompts: [], closed: undefined, hasShownWork: false };
    state.turns.push(state.open);
  }
  state.open.prompts.push({ prompt: event.prompt, message });
  state.turnOfPrompt.set(event.prompt, state.open);
}

/** A turn's result was written while `agy` still held some of the turn's prompts. */
function checkAnswered(state: FlowState, turn: Turn): void {
  for (const { message } of turn.prompts.filter((given) => !state.endings.has(given.prompt))) {
    let subject = "a result while agy still held a steered message";
    if (message === turn.opener) {
      subject = "a result while agy still held the opening message";
    }
    state.found.push({
      invariant: "a turn's result comes only once agy has answered every prompt of the turn",
      subject,
      about: message,
    });
  }
}

/** Whether `message` may yet be given to `agy`: it never was, or `agy` refused or lost its last prompt. */
function isResendable(state: FlowState, message: string): boolean {
  const last = state.prompts.get(message)?.at(-1);
  return last === undefined || RESENDABLE.has(state.endings.get(last));
}

/** An error result for a message `agy` does not hold: Desktop's word that it could not run. */
function onReported(state: FlowState, uuid: string): void {
  state.reported.add(uuid);
  if (state.startFailures <= (state.failuresAtSend.get(uuid) ?? 0)) {
    state.found.push({
      invariant: "Desktop is told a message could not run only when agy could not start",
      subject: "an error result for a message agy did not hold, though agy never failed to start",
      about: uuid,
    });
  }
}

function onResult(
  state: FlowState,
  result: { readonly uuid: string | null; readonly isError: boolean; readonly isStopped: boolean },
): void {
  const { uuid, isError, isStopped } = result;
  if (uuid === null) {
    return;
  }
  const { open } = state;
  if (open?.opener === uuid) {
    checkAnswered(state, open);
    const endings = new Map(open.prompts.map(({ prompt }) => [prompt, state.endings.get(prompt)]));
    open.closed = { isError, endings };
    state.open = undefined;
    return;
  }
  const isTold = state.withdrawn.has(uuid) || state.reported.has(uuid) || state.stops.stopped.has(uuid);
  if (open === undefined && state.stops.isStoppedAnswer({ uuid, isStopped }, isTold)) {
    return;
  }
  if (open === undefined && isError && state.sent.includes(uuid) && isResendable(state, uuid)) {
    onReported(state, uuid);
    return;
  }
  let subject = "a result naming a message that opened no turn";
  if (state.open !== undefined) {
    subject = "a result naming another message than the open turn's";
  }
  state.found.push({
    invariant: "each Desktop turn ends with one result, naming the message that opened it",
    subject,
    about: uuid,
  });
}

function onEvent(state: FlowState, event: TraceEvent): void {
  state.startFailures = state.countStartFailures(event);
  state.stops.note(event, {
    opener: state.open?.opener,
    unsent: (): readonly string[] => state.sent.filter((sent) => !isAccounted(state, sent)),
    givenBack: (): readonly string[] =>
      state.sent.filter((sent) => state.prompts.has(sent) && isResendable(state, sent)),
  });
  if (event.kind === "user") {
    state.sent.push(event.uuid);
    state.failuresAtSend.set(event.uuid, state.startFailures);
  } else if (event.kind === "prompt") {
    onPrompt(state, event);
  } else if (event.kind === "prompt_end") {
    state.endings.set(event.prompt, event.ending);
    if (event.ending === "ended" && state.turnOfPrompt.get(event.prompt)?.hasShownWork === true) {
      state.lostAfterWork.add(event.prompt);
    }
  } else if (event.kind === "frame") {
    if (state.open !== undefined && isAgentWorkFrame(event.line)) {
      state.open.hasShownWork = true;
    }
    const withdrawn = withdrawnOf(event.line);
    if (withdrawn !== undefined) {
      state.withdrawn.add(withdrawn);
    }
    const result = resultOf(event.line);
    if (result !== undefined) {
      onResult(state, result);
    }
  }
}

function endViolations(state: FlowState): readonly Violation[] {
  const told = new Set([...state.withdrawn, ...state.reported, ...state.stops.stopped]);
  const found: Violation[] = [...outcomeViolations({ turns: state.turns, told })];
  if (state.open !== undefined) {
    found.push({
      invariant: "each Desktop turn ends with one result, naming the message that opened it",
      subject: "a turn that never ended",
      about: state.open.opener,
    });
  }
  found.push(...state.stops.endViolations((message) => isAccounted(state, message)));
  const unsettled = state.sent.filter((sent) => !(isAccounted(state, sent) || state.stops.owed.has(sent)));
  for (const message of unsettled) {
    found.push({
      invariant: "every Desktop message reaches agy, unless Desktop withdrew it",
      subject: "a message that never reached agy",
      about: message,
    });
  }
  return found;
}

function flowViolations(trace: Trace, options: { readonly isEnd: boolean }): readonly Violation[] {
  const state: FlowState = {
    sent: [],
    withdrawn: new Set(),
    prompts: new Map(),
    endings: new Map(),
    reported: new Set(),
    failuresAtSend: new Map(),
    startFailures: 0,
    countStartFailures: startFailureCounter(),
    turns: [],
    turnOfPrompt: new Map(),
    lostAfterWork: new Set(),
    open: undefined,
    stops: createStopLedger(),
    found: [],
  };
  for (const event of trace) {
    onEvent(state, event);
  }
  const found = [...state.found, ...state.stops.found, ...textViolations(trace, options.isEnd)];
  if (options.isEnd) {
    found.push(...endViolations(state));
  }
  return found;
}

export { flowViolations };
