import {
  echoedOf,
  isAgentWorkFrame,
  resultOf,
  type Trace,
  type TraceEvent,
  withdrawnOf,
} from "./_acp-model-trace.ts";
import { startFailureCounter } from "./_acp-session-config-opens.ts";
import { endTurnViolations } from "./_acp-session-end-turn-checks.ts";
import {
  checkFirstDelivery,
  checkResend,
  type FlowState,
  isAccounted,
  isResendable,
  noteLetGo,
  onPromptEnd,
  onRead,
} from "./_acp-session-flow-delivery.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { isLateSteerFinishOf } from "./_acp-session-model-late-conditions.ts";
import { outcomeViolations, type Turn, turnAtDesktop } from "./_acp-session-outcome-checks.ts";
import { createStopLedger } from "./_acp-session-stop-checks.ts";
import { textViolations, utteranceOf } from "./_acp-session-text-checks.ts";
import type { JsonRecord } from "./acp.types.ts";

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
 *   while background work holds its prompt (`endTurnAtReply`); it needs `agy`'s reply in its transcript, which the
 *   model's `agy` writes only reads to, so it cannot occur here;
 * - work Desktop was shown is not run a second time without a word: a message `agy` was lost holding is given to
 *   the next `agy` only when nothing of its turn's work had reached Desktop (`isAgentWorkFrame`), or when it was
 *   steered into the turn and `agy` had not read it, so none of the work was its; otherwise the turn must say it
 *   failed, which the outcome rules hold;
 * - each turn's result says whether its messages were done (`_acp-session-outcome-checks.ts`);
 * - each text chunk `agy` streams reaches Desktop once, in the order `agy` said them (`_acp-session-text-checks.ts`).
 * Two restate the translator because Desktop's contract and the recorded session say nothing either way:
 * - a message reaches `agy` again only after `agy` refused or lost its prompt (`retireSteer`,
 *   `reviveAndResendPrompt`), or was stopped before its transcript showed it read the message, which `agy` then keeps
 *   unread and which is the next turn (`settleSteersAtTurnEnd`), or exited holding it unread: any other resend has
 *   `agy` run it twice;
 * - a Desktop turn is closed by one `result` naming the message that opened it (`user_message_uuid`), however many
 *   messages were steered into and consumed by it. Installed Desktop treats each `result` as its turn boundary (it
 *   clears pending steer state there) and reads `user_message_uuid` as the message the result answers; its result
 *   reader also recognizes an optional `user_message_uuids` list, which this translator never emits and no repository
 *   fixture exercises. The recorded session never sends a message mid-turn. A refused steer can be requeued and run
 *   after the turn; one covered by a Stop before `agy` consumed it gets its own stopped/error result outside the turn
 *   (`stopRefusedSteer`), which `isStoppedAnswer` allows; a steered message consumed by the turn is shown inside it
 *   (`showSteered`) and has no result of its own. Results naming no message (a turn `agy` began itself) return from
 *   `onResult` unchecked.
 */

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
  state.launchOf.set(event.prompt, event.launch);
  if (state.gone.has(event.launch)) {
    state.lost.add(event.prompt);
  }
  if (state.open === undefined) {
    // A turn given back with no result is still open for Desktop, with what it was shown of it.
    const given = turnAtDesktop(state.turns);
    const hasShownWork = given?.opener === message && given.hasShownWork;
    state.open = { opener: message, prompts: [], closed: undefined, hasShownWork };
    state.turns.push(state.open);
  }
  for (const carried of [message, ...(event.joined ?? [])]) {
    onGiven(state, { message: carried, prompt: event.prompt });
  }
}

/** `agy` was given `message` in prompt number `prompt`, alone or with others. */
function onGiven(state: FlowState, given: { readonly message: string; readonly prompt: number }): void {
  const { message, prompt } = given;
  state.letGo.delete(message);
  if (!(state.watched.has(state.launchOf.get(prompt) ?? -1) || state.prompts.has(message))) {
    state.unwatched.add(message);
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
  state.prompts.set(message, [...earlier, prompt]);
  const { open } = state;
  if (open !== undefined) {
    open.prompts.push({ prompt, message });
    state.turnOfPrompt.set(prompt, open);
  }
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
  isLateFinish: boolean,
): void {
  const { uuid, isError, isStopped } = result;
  if (uuid === null) {
    return;
  }
  const { open } = state;
  if (open !== undefined && (open.opener === uuid || isLateFinish)) {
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
  // A stopped result is an error too (`acp-stop-reason.policy.ts`), but never one saying the message could not run.
  if (open === undefined && isError && !isStopped && state.sent.includes(uuid) && isResendable(state, uuid)) {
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

function onFrame(state: FlowState, line: JsonRecord, trace: Trace, at: number): void {
  const utterance = utteranceOf(line);
  // agy's answer can give a turn back before the translator draws what agy asked ahead of it: that is the turn's too.
  const turn = turnAtDesktop(state.turns);
  if (utterance === true) {
    state.utteranceTurn = turn;
  }
  if (isAgentWorkFrame(line, state.lastUpdateKind)) {
    if ((line.type === "assistant" || line.type === "stream_event") && state.utteranceTurn !== undefined) {
      state.utteranceTurn.hasShownWork = true;
    } else if (turn !== undefined) {
      turn.hasShownWork = true;
    }
  }
  if (line.type === "assistant") {
    state.utteranceTurn = undefined;
  }
  state.lastUpdateKind = undefined;
  const echoed = echoedOf(line);
  if (echoed !== undefined) {
    state.presented.add(echoed);
  }
  const withdrawn = withdrawnOf(line);
  if (withdrawn !== undefined) {
    state.withdrawn.add(withdrawn);
  }
  const result = resultOf(line);
  if (result !== undefined) {
    // The checker split the retry from the preceding Desktop turn. Only that turn's opener can
    // finish it; an intervening result with no message UUID never opened or closed a Desktop turn.
    const isLate = state.turns.at(-2)?.opener === result.uuid && isLateSteerFinishOf(trace, at, state.open);
    onResult(state, result, isLate);
  }
}

function onEvent(state: FlowState, event: TraceEvent, trace: Trace, at: number): void {
  state.startFailures = state.countStartFailures(event);
  state.stops.note(event, {
    opener: state.open?.opener,
    unsent: (): readonly string[] => state.sent.filter((sent) => !isAccounted(state, sent)),
    givenBack: (): readonly string[] =>
      state.sent.filter((sent) => state.prompts.has(sent) && isResendable(state, sent)),
    presented: (): ReadonlySet<string> => state.presented,
  });
  if (event.kind === "update") {
    state.lastUpdateKind = event.update;
  } else if (event.kind !== "frame") {
    state.lastUpdateKind = undefined;
  }
  if (event.kind === "user") {
    state.sent.push(event.uuid);
    state.failuresAtSend.set(event.uuid, state.startFailures);
  } else if (event.kind === "prompt") {
    onPrompt(state, event);
  } else if (event.kind === "read") {
    onRead(state, event);
  } else if (event.kind === "exited" || event.kind === "closed") {
    state.gone.add(event.launch);
    if (event.kind === "exited") {
      state.exited.add(event.launch);
    }
  } else if (event.kind === "cancel" || event.kind === "cancel_idle") {
    state.stoppedUpTo.set(event.launch, Math.max(-1, ...state.launchOf.keys()));
  } else if (event.kind === "prompt_end") {
    onPromptEnd(state, event);
  } else if (event.kind === "frame") {
    onFrame(state, event.line, trace, at);
  }
  noteLetGo(state);
}

function endViolations(state: FlowState): readonly Violation[] {
  const told = new Set([...state.withdrawn, ...state.reported, ...state.stops.stopped]);
  const found: Violation[] = [
    ...outcomeViolations({
      turns: state.turns,
      told,
      read: state.read,
      readLater: state.readLater,
      unwatched: state.unwatched,
    }),
  ];
  if (state.open !== undefined) {
    found.push({
      invariant: "each Desktop turn ends with one result, naming the message that opened it",
      subject: "a turn that never ended",
      about: state.open.opener,
    });
  }
  found.push(...state.stops.endViolations((message) => isAccounted(state, message)));
  for (const message of [...state.letGo].filter((held) => !told.has(held))) {
    found.push({
      invariant: "a message agy let go of unread is given to agy again",
      subject: "a message agy held only as the copy it kept, which it reads and does not act on",
      about: message,
    });
  }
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
    atDoor: new Set(),
    reported: new Set(),
    failuresAtSend: new Map(),
    startFailures: 0,
    countStartFailures: startFailureCounter(),
    turns: [],
    turnOfPrompt: new Map(),
    lostAfterWork: new Set(),
    letGo: new Set(),
    read: new Set(),
    readPrompts: new Set(),
    readLater: new Set(),
    presented: new Set(),
    watched: new Set(),
    unwatched: new Set(),
    launchOf: new Map(),
    exited: new Set(),
    gone: new Set(),
    lost: new Set(),
    stoppedUpTo: new Map(),
    lastUpdateKind: undefined,
    open: undefined,
    utteranceTurn: undefined,
    stops: createStopLedger(),
    found: [],
  };
  for (const [at, event] of trace.entries()) {
    onEvent(state, event, trace, at);
  }
  const found = [...state.found, ...state.stops.found, ...textViolations(trace), ...endTurnViolations(trace)];
  if (options.isEnd) {
    found.push(...endViolations(state));
  }
  return found;
}

export { flowViolations };
