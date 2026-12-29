import { echoedOf, type PromptEnding, resultOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import type { JsonRecord } from "./acp.types.ts";
import { NOT_READ_NOTICE } from "./acp-give-back.service.ts";

/*
 * From Desktop's side: a person's message given to `agy` while a turn runs is shown as taken in (its echo, the
 * `isReplay` user line with the message's uuid) only once `agy` has read it, and before that turn's result. Desktop
 * keeps the message in its waiting band ("reads this message at its next step") until the echo, so an echo before the
 * read tells the person `agy` has what it has not read, and a result with the message unshown has Desktop hold the
 * session running for it and then let it go unread. `agy`'s read is its transcript's step for a prompt carrying the
 * message, or its finishing a turn (`done`), which it does only once it has read every prompt of it. A turn `agy`
 * stopped or was lost in before reading the message, or one whose prompt carrying it `agy` was lost holding (the turn's
 * opening message then given to the next `agy`), ends without showing it; it is then given again, which the outcome
 * rules hold. The echo of a message no prompt `agy` took carried yet, the one that
 * opens a turn, is not about a read.
 *
 * One echo comes with no read: a message `agy` let go of unread twice is not given a third time, and the person is
 * shown it all the same, so that it does not vanish. Its echo stands only with the line right after it that
 * says `agy` did not show that it read it (`NOT_READ_NOTICE`), so the person is never told `agy` has it. That line
 * comes under such an echo and nowhere else, and the message is not given to `agy` again.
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
  /**
   * The `agy`s that exited or were closed, and the prompts no `agy` took: given to one of them after it was gone, or
   * not given by the time their turn ended.
   */
  readonly gone: Set<number>;
  readonly lost: Set<number>;
  /** Messages `agy` has read. */
  readonly read: Set<string>;
  /**
   * The `agy`s whose transcript has shown a read, and the messages given to one once it had: only those can be shown
   * at their read. With no read of that `agy`'s seen, the translator shows a message as it is given
   * (`isAgyWatched`).
   */
  readonly watched: Set<number>;
  readonly heldForRead: Set<string>;
  readonly echoed: Set<string>;
  /**
   * A message just echoed that `agy` took and has not read. The next line may say `agy` showed no read of it, when it
   * was given twice (`isGivenTwice`). One held for its read (`heldForRead`) is early without that line.
   */
  unreadEcho: { readonly message: string; readonly isEarly: boolean } | undefined;
  /** The messages shown so, which `agy` is not given again. */
  readonly shownUnread: Set<string>;
  open: OpenTurn | undefined;
  readonly found: Violation[];
}

/** The messages prompt number `prompt` carried. */
function carriedBy(walk: ReadWalk, prompt: number): readonly string[] {
  return [walk.messageOf.get(prompt) ?? "", ...(walk.joinedOf.get(prompt) ?? [])];
}

/** Whether `agy` took a prompt carrying `message`, first or joined. */
function isTaken(walk: ReadWalk, message: string, prompts: readonly number[]): boolean {
  return prompts.some(
    (prompt) =>
      carriedBy(walk, prompt).includes(message) &&
      walk.endings.get(prompt) !== "refused" &&
      !walk.lost.has(prompt),
  );
}

/**
 * `agy` finished the turn: every prompt it still held is read, and with each every message it carried, those joined to
 * it included. It let go of one it was stopped with unread, and one an `agy` before it held went with that `agy`.
 */
function onDone(walk: ReadWalk, prompt: number): void {
  const taken = walk.open?.prompts.filter((given) => walk.endings.get(given) !== "refused") ?? [];
  if (taken.at(-1) !== prompt) {
    return;
  }
  for (const [given, launch] of walk.launchOf) {
    const ending = walk.endings.get(given);
    const isHeld =
      launch === walk.launchOf.get(prompt) && ending !== "refused" && !UNREAD_ENDINGS.has(ending);
    if (isHeld && !walk.lost.has(given)) {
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

/** Whether `message` was sent to an `agy` at least twice, taken or not, as the line under one shown as not read says. */
function isGivenTwice(walk: ReadWalk, message: string): boolean {
  return [...walk.messageOf.keys()].filter((prompt) => carriedBy(walk, prompt).includes(message)).length > 1;
}

function onEcho(walk: ReadWalk, message: string): void {
  walk.echoed.add(message);
  const given = [...walk.messageOf.keys()];
  if (isTaken(walk, message, given) && !walk.read.has(message)) {
    walk.unreadEcho = { message, isEarly: walk.heldForRead.has(message) };
  }
}

/** Whether a line tells the person that `agy` did not show a read of the message above it. */
function isNotReadNotice(event: TraceEvent | undefined): boolean {
  return event?.kind === "frame" && event.line.type === "system" && event.line.content === NOT_READ_NOTICE;
}

/**
 * Called with each event before it is walked, and with none at the trace's end: an echo with no read, of a message
 * held for one, stands only when `next` is the line saying so, and that line stands only right under the echo of a
 * message `agy` was given twice and has not read.
 */
function settleUnreadEcho(walk: ReadWalk, next: TraceEvent | undefined): void {
  const echo = walk.unreadEcho;
  walk.unreadEcho = undefined;
  const isNotice = isNotReadNotice(next);
  if (echo !== undefined && isNotice && isGivenTwice(walk, echo.message)) {
    walk.shownUnread.add(echo.message);
    return;
  }
  if (echo?.isEarly === true) {
    walk.found.push({
      invariant: INVARIANT,
      subject: "an echo before agy read the message",
      about: echo.message,
    });
  }
  if (isNotice) {
    walk.found.push({ invariant: INVARIANT, subject: "a not-read line under no message shown unread" });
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
  for (const message of [event.message, ...(event.joined ?? [])].filter((m) => walk.shownUnread.has(m))) {
    walk.found.push({
      invariant: INVARIANT,
      subject: "a message shown as not read was given to agy again",
      about: message,
    });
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

/** `agy` read a prompt: the messages it carried. */
function onRead(walk: ReadWalk, event: Extract<TraceEvent, { readonly kind: "read" }>): void {
  walk.watched.add(event.launch);
  for (const message of carriedBy(walk, event.prompt)) {
    walk.read.add(message);
  }
}

function onEvent(walk: ReadWalk, event: TraceEvent): void {
  if (event.kind === "prompt") {
    onPrompt(walk, event);
  } else if (event.kind === "prompt_end") {
    walk.endings.set(event.prompt, event.ending);
    walk.endOrder.set(event.prompt, walk.endOrder.size);
    if (event.isUngiven === true) {
      walk.lost.add(event.prompt);
    }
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
    unreadEcho: undefined,
    shownUnread: new Set(),
    open: undefined,
    found: [],
  };
  for (const event of trace) {
    settleUnreadEcho(walk, event);
    onEvent(walk, event);
  }
  settleUnreadEcho(walk, undefined);
  return walk.found;
}

export { readViolations };
