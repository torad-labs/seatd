import { desktopOf, startingHeld } from "./_acp-model-config.ts";
import { resultOf, type Trace, typeOf } from "./_acp-model-trace.ts";
import type { PickerReply } from "./_acp-session-config-ledger.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What Desktop is shown of the model, judged two ways:
 * - against `agy`: each init line and each turn's result names a model the running `agy` took, as the agent's side
 *   of the trace records it (an accepted `config` of `model` on that launch): the one it holds, or one it held since
 *   its current turn began. A turn's result may name the model the turn ran on, and `agy` decides a change when it
 *   arrives while the translator hears its answer later, so either is true for a while. While no launch runs, or the
 *   running one has taken no model yet, there is nothing to hold the line to;
 * - against Desktop's own choice: once a `set_model` is answered success, what follows names that model until Desktop
 *   asks for another.
 */

/** The models a line names to Desktop: an init line's model, or the keys of a result's model usage. */
function shownModelsOf(line: JsonRecord): readonly string[] {
  if (typeOf(line) === "system" && stringField(line, "subtype") === "init") {
    return [stringField(line, "model") ?? ""];
  }
  if (resultOf(line) !== undefined) {
    return Object.keys(recordField(line, "modelUsage") ?? {});
  }
  return [];
}

const FRAME = "frame ";

/** What a violation about the line at `at` is about: the line's place in the trace, so its condition can find it. */
function frameAbout(at: number): string {
  return `${FRAME}${String(at)}`;
}

/** The line a violation is about, and where it sits; none when it is about no line. */
function lineAbout(
  trace: Trace,
  about: string | undefined,
): { readonly at: number; readonly line: JsonRecord } | undefined {
  const at = Number((about ?? "").slice(FRAME.length));
  const event = trace[at];
  if (!about?.startsWith(FRAME) || event?.kind !== "frame") {
    return undefined;
  }
  return { at, line: event.line };
}

/** The running launch, and for each launch the models it took since its current turn began. */
interface Running {
  launch: number | undefined;
  readonly taken: Map<number, string[]>;
  readonly gone: Set<number>;
  /** Each prompt `agy` has yet to end, with its launch. */
  readonly prompts: Map<number, number>;
}

/**
 * A prompt given while its launch ran none begins a turn: what that launch took before is the earlier turn's. A
 * launch whose open asked for no model runs on the one `agy` starts with, so its turn is held to that. Not at the
 * open: an init line written before the open's model request is not yet judged.
 */
function onPrompt(running: Running, launch: number, prompt: number): void {
  const isTurnStart = ![...running.prompts.values()].includes(launch);
  running.prompts.set(prompt, launch);
  const taken = running.taken.get(launch) ?? [desktopOf(startingHeld().model)];
  if (isTurnStart) {
    running.taken.set(launch, taken.slice(-1));
  }
}

function noteRunning(running: Running, event: Trace[number]): void {
  if (event.kind === "opened" || event.kind === "config") {
    running.launch = Math.max(running.launch ?? event.launch, event.launch);
  }
  if (event.kind === "config" && event.option === "model" && event.refusal === undefined) {
    running.taken.set(event.launch, [...(running.taken.get(event.launch) ?? []), desktopOf(event.value)]);
  } else if (event.kind === "exited" || event.kind === "closed") {
    running.gone.add(event.launch);
  } else if (event.kind === "prompt") {
    onPrompt(running, event.launch, event.prompt);
  } else if (event.kind === "prompt_end") {
    running.prompts.delete(event.prompt);
  }
}

/** The Desktop names of the models a line may name now; none while no launch runs or it has taken none. */
function allowedModelsOf(running: Running): readonly string[] | undefined {
  if (running.launch === undefined || running.gone.has(running.launch)) {
    return undefined;
  }
  return running.taken.get(running.launch);
}

/** Lines naming a model the running `agy` neither holds nor held in its current turn. */
function heldShownViolations(trace: Trace): readonly Violation[] {
  const running: Running = { launch: undefined, taken: new Map(), gone: new Set(), prompts: new Map() };
  const found: Violation[] = [];
  for (const [at, event] of trace.entries()) {
    noteRunning(running, event);
    const allowed = allowedModelsOf(running);
    if (
      event.kind === "frame" &&
      allowed !== undefined &&
      shownModelsOf(event.line).some((model) => !allowed.includes(model))
    ) {
      found.push({
        invariant: "what Desktop is shown names the model agy holds",
        subject: "a line naming a model the running agy does not hold",
        about: frameAbout(at),
      });
    }
  }
  return found;
}

/** The trace span over which a taken model must be the one shown: up to Desktop's next model request or reply. */
function shownSpanOf(trace: Trace, replies: readonly PickerReply[], taken: PickerReply): number | undefined {
  const models = replies.filter((reply) => reply.subtype === "set_model" && reply !== taken);
  const sentBefore = trace
    .slice(0, taken.at)
    .filter(
      (event) => event.kind === "control" && stringField(event.request, "subtype") === "set_model",
    ).length;
  const answeredBefore = models.filter((other) => other.at < taken.at).length;
  // Another model change still pending when this one was answered: what follows may be either's.
  if (sentBefore - 1 > answeredBefore) {
    return undefined;
  }
  const nextRequest = trace.findIndex(
    (event, at) =>
      at > taken.at && event.kind === "control" && stringField(event.request, "subtype") === "set_model",
  );
  const ends = [trace.length, ...models.filter((other) => other.at > taken.at).map((other) => other.at)];
  if (nextRequest >= 0) {
    ends.push(nextRequest);
  }
  return Math.min(...ends);
}

/** The lines Desktop was shown after model `taken` was answered, before it asked again, each with the models named. */
function shownAfter(
  trace: Trace,
  replies: readonly PickerReply[],
  taken: PickerReply,
): readonly { readonly line: JsonRecord; readonly models: readonly string[] }[] {
  const end = shownSpanOf(trace, replies, taken);
  if (end === undefined) {
    return [];
  }
  return trace.slice(taken.at + 1, end).flatMap((event) => {
    if (event.kind !== "frame") {
      return [];
    }
    return [{ line: event.line, models: shownModelsOf(event.line) }];
  });
}

function appliedModelOf(reply: PickerReply): string | undefined {
  return stringField(recordField(reply.body, "applied"), "model");
}

/** Whether something Desktop was shown after model `taken` was answered, and before it asked again, names another. */
function isOtherShown(trace: Trace, replies: readonly PickerReply[], taken: PickerReply): boolean {
  const shown = shownAfter(trace, replies, taken).flatMap((line) => line.models);
  const end = shownSpanOf(trace, replies, taken) ?? taken.at;
  const settings = replies.filter(
    (reply) => reply.subtype === "get_settings" && reply.at > taken.at && reply.at < end,
  );
  shown.push(...settings.flatMap((reply) => appliedModelOf(reply) ?? []));
  return shown.some((model) => model !== taken.value);
}

function takenShownViolations(trace: Trace, replies: readonly PickerReply[]): readonly Violation[] {
  return replies
    .filter(
      (reply) => reply.subtype === "set_model" && reply.isSuccess && isOtherShown(trace, replies, reply),
    )
    .map((taken) => ({
      invariant: "once a model is taken, what Desktop is shown names it",
      subject: "a frame naming another model than the one taken",
      about: taken.id,
    }));
}

/** Whether a turn's result was shown while a model Desktop chose was the one to show: the window is not empty. */
function isResultShownAfterTaken(trace: Trace, replies: readonly PickerReply[]): boolean {
  return replies.some(
    (reply) =>
      reply.subtype === "set_model" &&
      reply.isSuccess &&
      shownAfter(trace, replies, reply).some(({ line }) => resultOf(line) !== undefined),
  );
}

export { heldShownViolations, isResultShownAfterTaken, lineAbout, shownModelsOf, takenShownViolations };
