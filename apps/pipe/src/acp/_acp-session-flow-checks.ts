import {
  drawnTextOf,
  framesOf,
  type PromptEnding,
  resultOf,
  type Trace,
  type TraceEvent,
  withdrawnOf,
} from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";

/*
 * The data-flow invariants of the session model: what Desktop sends reaches `agy`, and what `agy` says reaches
 * Desktop. They follow the translator's own rules, read from its code:
 * - each Desktop message is given to `agy` as one `session/prompt` (`sendUserPrompt`), in the order Desktop sent them;
 *   one sent while a turn runs is steered into it as a further prompt of that turn (`steerQueuedUser`);
 * - a message is given again only when `agy` refused its prompt (a refused steer goes back in the queue,
 *   `retireSteer`) or lost it (its `agy` ended before answering and the turn had drawn nothing, so it is sent to the
 *   new `agy`, `reviveAndResendPrompt`); a lost message that is not sent again ends its turn with an error result;
 * - Desktop may withdraw a message still queued (`cancel_async_message` answered `cancelled: true`), and a withdrawn
 *   message is never given to `agy`; a message `agy` could not be started for is answered by an error result naming it
 *   (`reportUnavailableTurn`);
 * - a Desktop turn ends with one `result` frame naming the message that opened it (`user_message_uuid`), however many
 *   prompts were steered into it; a turn `agy` began itself ends with one naming none;
 * - each text chunk `agy` streams is drawn as one `content_block_delta` carrying exactly that text
 *   (`appendChunk`), in a Desktop turn or one `agy` began itself.
 */

/** Endings after which a message may be given to `agy` again. */
const RESENDABLE: ReadonlySet<PromptEnding | undefined> = new Set(["refused", "ended"]);

interface Turn {
  readonly opener: string;
  isError: boolean | undefined;
}

interface FlowState {
  readonly sent: string[];
  readonly withdrawn: Set<string>;
  /** Each message's prompts, in order. */
  readonly prompts: Map<string, number[]>;
  readonly endings: Map<number, PromptEnding>;
  readonly turnOfPrompt: Map<number, Turn>;
  /** Messages Desktop was told by an error result could not run, never having reached `agy`. */
  readonly reported: Set<string>;
  open: Turn | undefined;
  readonly found: Violation[];
}

function isAccounted(state: FlowState, message: string): boolean {
  return state.prompts.has(message) || state.withdrawn.has(message) || state.reported.has(message);
}

function checkFirstDelivery(state: FlowState, message: string): void {
  const before = state.sent.slice(0, state.sent.indexOf(message));
  if (before.some((earlier) => !isAccounted(state, earlier))) {
    state.found.push({
      invariant: "messages first reach agy in the order Desktop sent them",
      subject: "a message overtook one sent before it",
    });
  }
}

function checkResend(state: FlowState, earlier: number): void {
  const ending = state.endings.get(earlier);
  if (!RESENDABLE.has(ending)) {
    let subject = "while agy still held its earlier prompt";
    if (ending !== undefined) {
      subject = "after agy took its earlier prompt";
    }
    state.found.push({ invariant: "a message reaches agy again only after agy refused or lost it", subject });
  }
}

function onPrompt(state: FlowState, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  const { message } = event;
  if (message === undefined || !state.sent.includes(message)) {
    state.found.push({
      invariant: "every prompt agy is given carries a message Desktop sent",
      subject: "a prompt carrying no message of Desktop's",
    });
    return;
  }
  if (state.withdrawn.has(message)) {
    state.found.push({ invariant: "a withdrawn message never reaches agy", subject: "a withdrawn message" });
  }
  const earlier = state.prompts.get(message) ?? [];
  const last = earlier.at(-1);
  if (last === undefined) {
    checkFirstDelivery(state, message);
  } else {
    checkResend(state, last);
  }
  state.prompts.set(message, [...earlier, event.prompt]);
  state.open ??= { opener: message, isError: undefined };
  state.turnOfPrompt.set(event.prompt, state.open);
}

function onResult(
  state: FlowState,
  result: { readonly uuid: string | null; readonly isError: boolean },
): void {
  const { uuid, isError } = result;
  if (uuid === null) {
    return;
  }
  if (state.open?.opener === uuid) {
    state.open.isError = isError;
    state.open = undefined;
    return;
  }
  if (state.open === undefined && isError && state.sent.includes(uuid) && !state.prompts.has(uuid)) {
    state.reported.add(uuid);
    return;
  }
  let subject = "a result naming a message that opened no turn";
  if (state.open !== undefined) {
    subject = "a result naming another message than the open turn's";
  }
  state.found.push({
    invariant: "each Desktop turn ends with one result, naming the message that opened it",
    subject,
  });
}

function onEvent(state: FlowState, event: TraceEvent): void {
  if (event.kind === "user") {
    state.sent.push(event.uuid);
  } else if (event.kind === "prompt") {
    onPrompt(state, event);
  } else if (event.kind === "prompt_end") {
    state.endings.set(event.prompt, event.ending);
  } else if (event.kind === "frame") {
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

function lostViolations(state: FlowState): readonly Violation[] {
  const found: Violation[] = [];
  for (const [message, prompts] of state.prompts) {
    const last = prompts.at(-1) ?? -1;
    const turn = state.turnOfPrompt.get(last);
    if (
      state.endings.get(last) !== "result" &&
      state.endings.get(last) !== "refused" &&
      turn?.isError !== true
    ) {
      let subject = "a message steered into the turn";
      if (turn?.opener === message) {
        subject = "the message that opened the turn";
      }
      found.push({
        invariant: "a message agy lost is sent again, or its turn's result says it failed",
        subject,
      });
    }
  }
  return found;
}

function endViolations(state: FlowState): readonly Violation[] {
  const found: Violation[] = [...lostViolations(state)];
  if (state.open !== undefined) {
    found.push({
      invariant: "each Desktop turn ends with one result, naming the message that opened it",
      subject: "a turn that never ended",
    });
  }
  if (state.sent.some((message) => !isAccounted(state, message))) {
    found.push({
      invariant: "every Desktop message reaches agy, unless Desktop withdrew it",
      subject: "a message that never reached agy",
    });
  }
  return found;
}

/** Every text `agy` streamed, drawn once each, in the order `agy` said them. */
function textViolations(trace: Trace): readonly Violation[] {
  const said: string[] = [];
  for (const event of trace) {
    if (event.kind === "said") {
      said.push(event.text);
    }
  }
  const saidSet = new Set(said);
  const drawn = framesOf(trace)
    .map(drawnTextOf)
    .filter((text): text is string => text !== undefined && saidSet.has(text));
  const invariant = "every text agy streams reaches Desktop once, in order";
  if (said.some((text) => !drawn.includes(text))) {
    return [{ invariant, subject: "a text Desktop never saw" }];
  }
  if (drawn.length > said.length) {
    return [{ invariant, subject: "a text drawn twice" }];
  }
  if (drawn.some((text, index) => said[index] !== text)) {
    return [{ invariant, subject: "texts drawn out of order" }];
  }
  return [];
}

function flowViolations(trace: Trace, options: { readonly isEnd: boolean }): readonly Violation[] {
  const state: FlowState = {
    sent: [],
    withdrawn: new Set(),
    prompts: new Map(),
    endings: new Map(),
    turnOfPrompt: new Map(),
    reported: new Set(),
    open: undefined,
    found: [],
  };
  for (const event of trace) {
    onEvent(state, event);
  }
  const found = [...state.found, ...textViolations(trace)];
  if (options.isEnd) {
    found.push(...endViolations(state));
  }
  return found;
}

export { flowViolations };
