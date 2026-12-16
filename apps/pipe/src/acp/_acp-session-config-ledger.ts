import { desktopOf, type Held, startingHeld } from "./_acp-model-config.ts";
import { answeredIdOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The model picker's requests in a session-model run, each paired with its reply and with what `agy` did between the
 * two: the refusals it gave, whether it failed to start, and the model and level the running `agy` held when the
 * reply was written. Read from the trace alone, for the configuration checks, their exceptions and their coverage.
 */

type PickerSubtype = "set_model" | "effort" | "get_settings";

/** Where the session stood when a request was sent, as Desktop would find it. */
type AgentStand =
  | "before initialize"
  | "open in flight"
  | "turn running"
  | "agy exited"
  | "open failed"
  | "agy running";

interface Refusal {
  readonly launch: number;
  readonly option: string;
  readonly value: string;
  readonly words: string;
  /** The launch's first request for this option: the open's, which a later one is not. */
  readonly isAtOpen: boolean;
}

interface PickerRequest {
  readonly id: string;
  readonly subtype: PickerSubtype;
  /** The model or level asked for. */
  readonly value: string | undefined;
  readonly sentAt: number;
  /** Sent before Desktop's first `initialize` and before any `agy` was started: a launch flag, with none to ask. */
  readonly isLaunchFlag: boolean;
  readonly stand: AgentStand;
  readonly refusals: Refusal[];
  /** `agy` could not be started between the request and its reply, with the reason the model gives. */
  hasStartFailed: boolean;
  /** An `agy` exited before answering its open between the request and its reply, giving no reason. */
  hasDiedOpening: boolean;
}

interface PickerReply extends PickerRequest {
  readonly at: number;
  readonly isSuccess: boolean;
  readonly error: string;
  readonly body: JsonRecord | undefined;
  /** What the running `agy` held when the reply was written; none when no `agy` ran. */
  readonly holding: Held | undefined;
}

interface Walk {
  readonly pending: Map<string, PickerRequest[]>;
  readonly replies: PickerReply[];
  readonly held: Map<number, Held>;
  readonly asked: Set<string>;
  readonly gone: Set<number>;
  readonly exited: Set<number>;
  /** Launches whose open failed on the model they were opened with. */
  readonly refusedOpen: Set<number>;
  readonly openPrompts: Set<number>;
  /** Launches whose open `agy` has yet to answer. */
  readonly opening: Set<number>;
  last: number | undefined;
  hasInitialized: boolean;
  /** Whether any `agy` was started yet: a message before `initialize` starts one too. */
  hasLaunched: boolean;
  hasStartFailedSinceLast: boolean;
}

function pickerOf(
  request: JsonRecord,
): { readonly subtype: PickerSubtype; readonly value?: string | undefined } | undefined {
  const subtype = stringField(request, "subtype");
  const settings = recordField(request, "settings");
  if (subtype === "set_model") {
    return { subtype, value: stringField(request, "model") };
  }
  if (subtype === "get_settings") {
    return { subtype };
  }
  const effort = stringField(settings, "effortLevel");
  if (subtype === "apply_flag_settings" && effort !== undefined && Object.keys(settings ?? {}).length === 1) {
    return { subtype: "effort", value: effort };
  }
  return undefined;
}

function standOf(walk: Walk): AgentStand {
  if (!(walk.hasInitialized || walk.hasLaunched)) {
    return "before initialize";
  }
  if (walk.opening.size > 0) {
    return "open in flight";
  }
  if (walk.openPrompts.size > 0) {
    return "turn running";
  }
  if (walk.last !== undefined && walk.exited.has(walk.last)) {
    return "agy exited";
  }
  if (walk.hasStartFailedSinceLast || (walk.last !== undefined && walk.refusedOpen.has(walk.last))) {
    return "open failed";
  }
  return "agy running";
}

function onControl(walk: Walk, event: Extract<TraceEvent, { readonly kind: "control" }>, at: number): void {
  const picker = pickerOf(event.request);
  if (picker !== undefined) {
    const request: PickerRequest = {
      id: event.id,
      ...picker,
      value: picker.value,
      sentAt: at,
      isLaunchFlag: !(walk.hasInitialized || walk.hasLaunched),
      stand: standOf(walk),
      refusals: [],
      hasStartFailed: false,
      hasDiedOpening: false,
    };
    walk.pending.set(event.id, [...(walk.pending.get(event.id) ?? []), request]);
  }
  walk.hasInitialized ||= stringField(event.request, "subtype") === "initialize";
}

function allPending(walk: Walk): readonly PickerRequest[] {
  return [...walk.pending.values()].flat();
}

function onConfig(walk: Walk, event: Extract<TraceEvent, { readonly kind: "config" }>): void {
  walk.hasLaunched = true;
  if (walk.last === undefined || event.launch > walk.last) {
    walk.last = event.launch;
    walk.hasStartFailedSinceLast = false;
  }
  const key = [event.launch, event.option].join(":");
  const isAtOpen = !walk.asked.has(key);
  walk.asked.add(key);
  const held = walk.held.get(event.launch) ?? startingHeld();
  walk.held.set(event.launch, held);
  if (event.refusal === undefined) {
    if (event.option === "model") {
      held.model = event.value;
    } else {
      held.effort = event.value;
    }
    return;
  }
  if (isAtOpen && event.option === "model") {
    walk.refusedOpen.add(event.launch);
  }
  const refusal = { ...event, words: event.refusal, isAtOpen };
  for (const request of allPending(walk)) {
    request.refusals.push(refusal);
  }
}

function holdingOf(walk: Walk): Held | undefined {
  if (walk.last === undefined || walk.gone.has(walk.last)) {
    return undefined;
  }
  const held = walk.held.get(walk.last);
  if (held === undefined) {
    return undefined;
  }
  return { ...held };
}

function onFrame(walk: Walk, line: JsonRecord, at: number): void {
  const id = answeredIdOf(line);
  const request = walk.pending.get(id ?? "")?.shift();
  if (request === undefined) {
    return;
  }
  const response = recordField(line, "response");
  walk.replies.push({
    ...request,
    at,
    isSuccess: stringField(response, "subtype") === "success",
    error: stringField(response, "error") ?? "",
    body: recordField(response, "response"),
    holding: holdingOf(walk),
  });
}

function onGone(walk: Walk, event: Extract<TraceEvent, { readonly kind: "exited" | "closed" }>): void {
  if (event.kind === "exited" && walk.opening.has(event.launch)) {
    for (const request of allPending(walk)) {
      request.hasDiedOpening = true;
    }
  }
  walk.opening.delete(event.launch);
  walk.gone.add(event.launch);
  if (event.kind === "exited") {
    walk.exited.add(event.launch);
  }
}

function onEvent(walk: Walk, event: TraceEvent, at: number): void {
  if (event.kind === "control") {
    onControl(walk, event, at);
  } else if (event.kind === "config") {
    onConfig(walk, event);
  } else if (event.kind === "frame") {
    onFrame(walk, event.line, at);
  } else if (event.kind === "start_failed") {
    walk.hasStartFailedSinceLast = true;
    for (const request of allPending(walk)) {
      request.hasStartFailed = true;
    }
  } else if (event.kind === "open_held") {
    walk.opening.add(event.launch);
    walk.hasLaunched = true;
  } else if (event.kind === "open_released") {
    walk.opening.delete(event.launch);
  } else if (event.kind === "exited" || event.kind === "closed") {
    onGone(walk, event);
  } else if (event.kind === "prompt") {
    walk.openPrompts.add(event.prompt);
  } else if (event.kind === "prompt_end") {
    walk.openPrompts.delete(event.prompt);
  }
}

/** Every picker request answered in `trace`, with its reply, in the order the replies came. */
function pickerRepliesOf(trace: Trace): readonly PickerReply[] {
  const walk: Walk = {
    pending: new Map(),
    replies: [],
    held: new Map(),
    asked: new Set(),
    gone: new Set(),
    exited: new Set(),
    refusedOpen: new Set(),
    openPrompts: new Set(),
    opening: new Set(),
    last: undefined,
    hasInitialized: false,
    hasLaunched: false,
    hasStartFailedSinceLast: false,
  };
  for (const [at, event] of trace.entries()) {
    onEvent(walk, event, at);
  }
  return walk.replies;
}

/**
 * Counts, event by event, the times `agy` could not be started as Desktop sees it: a start that failed, an open that
 * failed on the model it was opened with, and an `agy` that exited before answering its open.
 */
function startFailureCounter(): (event: TraceEvent) => number {
  const askedModel = new Set<number>();
  const opening = new Set<number>();
  let count = 0;
  return (event: TraceEvent): number => {
    if (event.kind === "start_failed" || (event.kind === "exited" && opening.has(event.launch))) {
      count += 1;
    } else if (event.kind === "config" && event.option === "model") {
      count += Number(event.refusal !== undefined && !askedModel.has(event.launch));
      askedModel.add(event.launch);
    } else if (event.kind === "open_held") {
      opening.add(event.launch);
    } else if (event.kind === "open_released") {
      opening.delete(event.launch);
    }
    return count;
  };
}

/** `agy` refused the value a change asked for the next time it was asked for it, from the request on. */
function isRefusedWhenAsked(trace: Trace, reply: PickerReply): boolean {
  let option = "thought_level";
  if (reply.subtype === "set_model") {
    option = "model";
  }
  const asked = trace.find(
    (event, at) =>
      at > reply.sentAt &&
      event.kind === "config" &&
      event.option === option &&
      (reply.value === event.value || reply.value === desktopOf(event.value)),
  );
  return asked?.kind === "config" && asked.refusal !== undefined;
}

export type { AgentStand, PickerReply, PickerSubtype, Refusal };
export { isRefusedWhenAsked, pickerRepliesOf, startFailureCounter };
