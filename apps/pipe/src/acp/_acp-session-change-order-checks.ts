import { desktopOf } from "./_acp-model-config.ts";
import { answeredIdOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { Invariant, Violation } from "./_acp-session-invariants.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A message a person sent after changing the model or the effort is never given to `agy` before `agy` was
 * given that change, stated from the person's side: the message was written for the change, so it runs with it. Only a
 * message that begins a turn is held to it, as `agy` runs a whole turn on the settings it began it with. A
 * change counts as given once `agy` was asked for it, whether it took it or refused it (`config` events),
 * or once Desktop was answered that it failed. A later change of the same setting given first stands for
 * the earlier ones: a message written between them then runs with what the person chose last.
 */

const INVARIANT: Invariant =
  "a message that begins a turn reaches agy only once agy was given each change of model or effort sent before it";

/** A change Desktop asked for that `agy` was not given yet: the setting, its value as `agy` is asked for it, and id. */
interface Unsent {
  readonly setting: "model" | "effort";
  readonly value: string;
  readonly id: string;
  /** Desktop's order among the changes it asked for, for the evidence a later request of a value gives. */
  readonly seq?: number;
}

/** A change Desktop asked for, in the order it asked, whether or not it is still pending. */
interface Asked {
  readonly setting: Unsent["setting"];
  readonly value: string;
  readonly seq: number;
}

/** The change a Desktop request asks for, if it is one a message can be written for. */
function changeOf(event: Extract<TraceEvent, { readonly kind: "control" }>): Unsent | undefined {
  const subtype = stringField(event.request, "subtype");
  let change: Pick<Unsent, "setting"> & { readonly value: string | undefined };
  if (subtype === "set_model") {
    change = { setting: "model", value: stringField(event.request, "model") };
  } else if (subtype === "apply_flag_settings") {
    change = {
      setting: "effort",
      value: stringField(recordField(event.request, "settings"), "effortLevel"),
    };
  } else {
    return undefined;
  }
  if (change.value === undefined) {
    return undefined;
  }
  return { setting: change.setting, value: change.value, id: event.id };
}

/** What a `config` event asked `agy` for, as Desktop names it. */
function givenOf(event: Extract<TraceEvent, { readonly kind: "config" }>): Pick<Unsent, "setting" | "value"> {
  if (event.option === "model") {
    return { setting: "model", value: desktopOf(event.value) };
  }
  return { setting: "effort", value: event.value };
}

/**
 * `agy` was asked for `value` of `setting`: that change, and every earlier one of the setting, is given. A value no
 * pending change matches is given only when Desktop itself asked for that value after the pending changes: an opening
 * handshake's own value (`default`) stands for no change of Desktop's.
 */
function onGiven(walk: ChangeWalk, setting: Unsent["setting"], value: string): void {
  const { unsent } = walk;
  for (const waiting of walk.unanswered.values()) {
    if (waiting.change === keyOf({ setting, value })) {
      waiting.hasFailed = false;
    }
  }
  const last = unsent.findLastIndex((change) => change.setting === setting && change.value === value);
  let from = last;
  if (from === -1) {
    const evidence = walk.asked.findLast((ask) => ask.setting === setting && ask.value === value);
    if (evidence === undefined) {
      return;
    }
    from = unsent.findLastIndex(
      (change) => change.setting === setting && (change.seq ?? Number.POSITIVE_INFINITY) <= evidence.seq,
    );
  }
  for (let at = from; at >= 0; at -= 1) {
    if (unsent[at]?.setting === setting) {
      unsent.splice(at, 1);
    }
  }
}

/** The copies of one request Desktop sent under one id that it was not answered yet. */
interface Unanswered {
  readonly change: string;
  copies: number;
  /** A copy was answered that it failed, and `agy` was not asked for the change since: the next copy asks anew. */
  hasFailed: boolean;
}

interface ChangeWalk {
  readonly unsent: Unsent[];
  /** Every change Desktop asked for, in the order asked. */
  readonly asked: Asked[];
  nextSeq: number;
  /**
   * The changes Desktop was not answered yet, by request id: one sent again under its id is the same request. Each
   * copy is answered, so one stays unanswered until all its copies are.
   */
  readonly unanswered: Map<string, Unanswered>;
  /** For each message Desktop sent, the changes not given yet as it was sent. */
  readonly writtenFor: Map<string, readonly Unsent[]>;
  /** The prompts `agy` holds: one given while it holds another joins that turn. */
  readonly open: Set<number>;
  readonly found: Violation[];
}

function keyOf(change: Pick<Unsent, "setting" | "value">): string {
  return `${change.setting}=${change.value}`;
}

/**
 * A change Desktop asked for, unless it is one it sent again under the id of the same request not yet answered. Sent
 * again after a copy failed before `agy` was asked for it, it is asked for anew.
 */
function onControl(walk: ChangeWalk, event: Extract<TraceEvent, { readonly kind: "control" }>): void {
  const change = changeOf(event);
  if (change === undefined) {
    return;
  }
  const seq = walk.nextSeq;
  walk.nextSeq += 1;
  walk.asked.push({ setting: change.setting, value: change.value, seq });
  const key = keyOf(change);
  const waiting = walk.unanswered.get(change.id);
  if (waiting?.change === key) {
    waiting.copies += 1;
    if (!waiting.hasFailed) {
      return;
    }
    waiting.hasFailed = false;
  } else {
    walk.unanswered.set(change.id, { change: key, copies: 1, hasFailed: false });
  }
  walk.unsent.push({ ...change, seq });
}

/**
 * Desktop's answer to a change: one copy of it is answered; one saying it failed told the person, so it holds nothing.
 * An answer is to the latest request sent under its id.
 */
function onFrame(walk: ChangeWalk, line: Extract<TraceEvent, { readonly kind: "frame" }>["line"]): void {
  const id = answeredIdOf(line);
  if (id === undefined) {
    return;
  }
  const waiting = walk.unanswered.get(id);
  if (waiting !== undefined) {
    waiting.copies -= 1;
    if (waiting.copies === 0) {
      walk.unanswered.delete(id);
    }
  }
  const at = walk.unsent.findLastIndex((change) => change.id === id);
  if (at >= 0 && stringField(recordField(line, "response"), "subtype") === "error") {
    walk.unsent.splice(at, 1);
    if (waiting !== undefined) {
      waiting.hasFailed = true;
    }
  }
}

function onPrompt(walk: ChangeWalk, prompt: number, message: string): void {
  const isOpening = walk.open.size === 0;
  walk.open.add(prompt);
  if (isOpening && (walk.writtenFor.get(message) ?? []).some((change) => walk.unsent.includes(change))) {
    walk.found.push({
      invariant: INVARIANT,
      subject: "a message given before a change sent before it",
      about: message,
    });
  }
}

/** Each message given to `agy` while a change Desktop sent before it was not given yet. */
function changeOrderViolations(trace: Trace): readonly Violation[] {
  const walk: ChangeWalk = {
    unsent: [],
    asked: [],
    nextSeq: 0,
    unanswered: new Map(),
    writtenFor: new Map(),
    open: new Set(),
    found: [],
  };
  for (const event of trace) {
    if (event.kind === "control") {
      onControl(walk, event);
    } else if (event.kind === "user") {
      walk.writtenFor.set(event.uuid, [...walk.unsent]);
    } else if (event.kind === "config") {
      const given = givenOf(event);
      onGiven(walk, given.setting, given.value);
    } else if (event.kind === "frame") {
      onFrame(walk, event.line);
    } else if (event.kind === "prompt" && event.message !== undefined) {
      onPrompt(walk, event.prompt, event.message);
    } else if (event.kind === "prompt_end") {
      walk.open.delete(event.prompt);
    }
  }
  return walk.found;
}

export { changeOrderViolations };
