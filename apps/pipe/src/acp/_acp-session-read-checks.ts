import {
  echoedOf,
  isOwnRead,
  type PromptEnding,
  resultOf,
  type Trace,
  type TraceEvent,
} from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";

/*
 * From Desktop's side: a person's message given to `agy` while a turn runs is shown as taken in (its echo, the
 * `isReplay` user line with the message's uuid) only once `agy` has read it, and before that turn's result. Desktop
 * keeps the message in its waiting band ("reads this message at its next step") until the echo, so an echo before the
 * read tells the person `agy` has what it has not read, and a result with the message unshown has Desktop hold the
 * session running for it and then let it go unread. `agy`'s read is its transcript's step for a prompt carrying the
 * message, or its finishing a turn (`done` on the newest prompt of the turn), which it does only once it has read
 * every prompt it took, on this launch or, kept unread, on one before it on the conversation. A read of a copy an `agy`
 * before it was lost holding is the read of a message it carried only when this `agy` was given that message again:
 * `agy` reads such a copy first with the next prompt it takes, as one it kept through a Stop. A turn `agy`
 * stopped or was lost in before reading the message, or one whose prompt carrying it `agy` was lost holding (the turn's
 * opening message then given to the next `agy`), ends without showing it; it is then given again, which the outcome
 * rules hold. The echo of a message no prompt `agy` took carried yet, the one that
 * opens a turn, is not about a read.
 */

const INVARIANT =
  "a person's steered message is echoed to Desktop only after agy's read of it, and before the turn's result";
/** Endings that leave a message `agy` had not read unread: it was stopped, or lost. */
const UNREAD_ENDINGS: ReadonlySet<PromptEnding | undefined> = new Set(["cancelled", "ended"]);

interface OpenTurn {
  readonly opener: string;
  /** The prompts given while the turn ran, in order, the opening one first. */
  readonly prompts: number[];
}

interface ReadWalk {
  readonly messageOf: Map<number, string>;
  /** The messages each prompt gave after its first (`takeHeldBehind`), read with it. */
  readonly joinedOf: Map<number, readonly string[]>;
  readonly launchOf: Map<number, number>;
  readonly endings: Map<number, PromptEnding>;
  /** The order the prompts ended in, and the `agy`s that exited. */
  readonly endOrder: Map<number, number>;
  readonly exited: Set<number>;
  /** The `agy`s that exited or were closed, and the prompts given to one of them after it was gone, which no `agy` took. */
  readonly gone: Set<number>;
  readonly lost: Set<number>;
  /** Messages `agy` has read. */
  readonly read: Set<string>;
  /**
   * The `agy`s whose transcript has shown a read, and the messages given to one once it had: only those can be shown
   * at their read. With no read of that `agy`'s seen, the translator shows a message as it is given
   * (`isReadWatched`, `isAgyWatched`).
   */
  readonly watched: Set<number>;
  readonly heldForRead: Set<string>;
  readonly echoed: Set<string>;
  open: OpenTurn | undefined;
  readonly found: Violation[];
}

/** The messages prompt number `prompt` carried. */
function carriedBy(walk: ReadWalk, prompt: number): readonly string[] {
  return [walk.messageOf.get(prompt) ?? "", ...(walk.joinedOf.get(prompt) ?? [])];
}

/** Whether `agy` took a prompt carrying `message`, first or joined: one it did not turn away at the door. */
function isTaken(walk: ReadWalk, message: string, prompts: readonly number[]): boolean {
  return prompts.some(
    (prompt) => carriedBy(walk, prompt).includes(message) && walk.endings.get(prompt) !== "refused",
  );
}

/**
 * `agy` finished the newest prompt of the turn: every prompt it took is read, those an `agy` before it on the
 * conversation kept unread among them, and with each every message it carried, those joined to it included: the
 * prompt's text holds them, however an earlier prompt carrying one ended.
 */
function onDone(walk: ReadWalk, prompt: number): void {
  const taken = walk.open?.prompts.filter((given) => walk.endings.get(given) !== "refused") ?? [];
  if (taken.at(-1) !== prompt) {
    return;
  }
  for (const given of walk.messageOf.keys()) {
    if (walk.endings.get(given) !== "refused" && !walk.lost.has(given)) {
      for (const message of carriedBy(walk, given)) {
        walk.read.add(message);
      }
    }
  }
}

/** `agy` answered `own` as a later prompt of the turn came, and then failed that one: it still holds `own` unread. */
function isHeldPastFailure(walk: ReadWalk, turn: OpenTurn, own: number): boolean {
  const endedAt = walk.endOrder.get(own) ?? Number.POSITIVE_INFINITY;
  return turn.prompts.some(
    (later) =>
      later > own &&
      walk.launchOf.get(later) === walk.launchOf.get(own) &&
      walk.endings.get(later) === "refused" &&
      (walk.endOrder.get(later) ?? -1) > endedAt,
  );
}

function onEcho(walk: ReadWalk, message: string): void {
  walk.echoed.add(message);
  const given = [...walk.messageOf.keys()];
  if (walk.heldForRead.has(message) && isTaken(walk, message, given) && !walk.read.has(message)) {
    walk.found.push({ invariant: INVARIANT, subject: "an echo before agy read the message", about: message });
  }
}

/**
 * The turn's result: each message steered into it `agy` took, or joined to a prompt it took, is shown, unless `agy`
 * stopped or lost it unread (the turn's last prompt or the message's own ending so, or its `agy` exited), or still
 * holds it unread past a later prompt it failed; such a message is shown at its read in a later turn.
 */
function onResult(walk: ReadWalk, turn: OpenTurn): void {
  const taken = turn.prompts.filter((prompt) => walk.endings.get(prompt) !== "refused");
  const isCut = (prompt: number | undefined): boolean => UNREAD_ENDINGS.has(walk.endings.get(prompt ?? -1));
  const isTurnCut = isCut(taken.at(-1));
  // Every message a taken prompt carried, those joined to it included: each is shown at `agy`'s read of it.
  const steered = new Set(
    taken.flatMap((prompt) => carriedBy(walk, prompt)).filter((m) => m !== turn.opener && m !== ""),
  );
  const isUnshown = (message: string): boolean => {
    const own = taken.findLast((prompt) => carriedBy(walk, prompt).includes(message)) ?? -1;
    const isLost = walk.exited.has(walk.launchOf.get(own) ?? -1);
    const isLetGo = isTurnCut || isCut(own) || isLost || isHeldPastFailure(walk, turn, own);
    const isLeftUnread = isLetGo && !walk.read.has(message);
    return !(walk.echoed.has(message) || isLeftUnread);
  };
  for (const message of [...steered].filter(isUnshown)) {
    walk.found.push({
      invariant: INVARIANT,
      subject: "a result while a steered message was not shown",
      about: message,
    });
  }
}

function onPrompt(walk: ReadWalk, event: Extract<TraceEvent, { readonly kind: "prompt" }>): void {
  if (event.message === undefined) {
    return;
  }
  // Every message given to an `agy` whose reads can be seen waits for its read, first or joined, whenever it was
  // first given: one first given unseen was shown then, and an echo of it again before this `agy` reads it is early.
  if (walk.watched.has(event.launch)) {
    for (const message of [event.message, ...(event.joined ?? [])]) {
      walk.heldForRead.add(message);
    }
  }
  walk.messageOf.set(event.prompt, event.message);
  walk.joinedOf.set(event.prompt, event.joined ?? []);
  walk.launchOf.set(event.prompt, event.launch);
  if (walk.gone.has(event.launch)) {
    walk.lost.add(event.prompt);
  }
  walk.open ??= { opener: event.message, prompts: [] };
  walk.open.prompts.push(event.prompt);
}

function onFrame(walk: ReadWalk, line: JsonRecord): void {
  const echoed = echoedOf(line);
  if (echoed !== undefined) {
    onEcho(walk, echoed);
  }
  const result = resultOf(line);
  if (walk.open !== undefined && result?.uuid === walk.open.opener) {
    onResult(walk, walk.open);
    walk.open = undefined;
  }
}

/**
 * `agy` read a prompt: the messages it carried. Of a copy an `agy` before it was lost holding, only those this `agy`
 * was given again, which it reads with it; any other it was not given, so does not act on.
 */
function onRead(walk: ReadWalk, event: Extract<TraceEvent, { readonly kind: "read" }>): void {
  // Only a read of one of its own prompts shows that this `agy`'s reads can be seen (`isAgyWatched`).
  if (isOwnRead(event, walk.launchOf, (prompt) => carriedBy(walk, prompt))) {
    walk.watched.add(event.launch);
  }
  let read = carriedBy(walk, event.prompt);
  if (walk.launchOf.get(event.prompt) !== event.launch) {
    const given = [...walk.launchOf]
      .filter(([, launch]) => launch === event.launch)
      .flatMap(([prompt]) => carriedBy(walk, prompt));
    read = read.filter((message) => given.includes(message));
  }
  for (const message of read) {
    walk.read.add(message);
  }
}

function onEvent(walk: ReadWalk, event: TraceEvent): void {
  if (event.kind === "prompt") {
    onPrompt(walk, event);
  } else if (event.kind === "prompt_end") {
    walk.endings.set(event.prompt, event.ending);
    walk.endOrder.set(event.prompt, walk.endOrder.size);
    if (event.ending === "done") {
      onDone(walk, event.prompt);
    }
  } else if (event.kind === "exited" || event.kind === "closed") {
    walk.gone.add(event.launch);
    if (event.kind === "exited") {
      walk.exited.add(event.launch);
    }
  } else if (event.kind === "read") {
    onRead(walk, event);
  } else if (event.kind === "frame") {
    onFrame(walk, event.line);
  }
}

/** Every steered message echoed before `agy` read it, and every turn's result written while one was unshown. */
function readViolations(trace: Trace): readonly Violation[] {
  const walk: ReadWalk = {
    messageOf: new Map(),
    joinedOf: new Map(),
    launchOf: new Map(),
    endings: new Map(),
    endOrder: new Map(),
    exited: new Set(),
    gone: new Set(),
    lost: new Set(),
    read: new Set(),
    watched: new Set(),
    heldForRead: new Set(),
    echoed: new Set(),
    open: undefined,
    found: [],
  };
  for (const event of trace) {
    onEvent(walk, event);
  }
  return walk.found;
}

export { readViolations };
