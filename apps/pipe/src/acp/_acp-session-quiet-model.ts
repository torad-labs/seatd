import { closeAndSettle } from "./_acp-model-close.ts";
import type { Trace } from "./_acp-model-trace.ts";
import { isHolding, liveLaunch, settle } from "./_acp-model-world.ts";
import { applyOp, openCards } from "./_acp-session-model.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { hangUpStartSessions } from "./_acp-session-quiet-bridge.ts";
import { applyOwnCardOp } from "./_acp-session-quiet-cards.ts";
import {
  desktopViewOf,
  QUIET_INVARIANTS,
  type QuietViolation,
  stateViolations,
  textOnceViolations,
  unansweredViolations,
} from "./_acp-session-quiet-checks.ts";
import { exceptionFor } from "./_acp-session-quiet-exceptions.ts";
import type { QuietOp } from "./_acp-session-quiet-ops.ts";
import { isAcpCallOpen, isStopAwaited } from "./_acp-session-quiet-owed.ts";
import {
  isNewestPromptAnswered,
  isOwnTurnOpen,
  isTextOp,
  isThoughtOp,
  noteOwnTurn,
  type OwnTurn,
} from "./_acp-session-quiet-own.ts";
import { noteReached } from "./_acp-session-quiet-reached.ts";
import { newDedup } from "./_acp-session-quiet-record.ts";
import {
  echoReply,
  givenCount,
  initializeQuiet,
  type QuietRun,
  readPrompts,
  SETTLE_WAIT_MS,
  sayWaiting,
  sayWord,
  startQuietRun,
  writeStep,
} from "./_acp-session-quiet-run.ts";

/*
 * The session model with `agy`'s transcript, the clock a turn waits on and Desktop's SDK bridge
 * (`_acp-session-quiet-run.ts`), over the operations of `_acp-session-quiet-ops.ts`. After every operation, while
 * Desktop listens, it checks what Desktop is shown (`_acp-session-quiet-checks.ts`): never `idle` while a person's turn
 * is open, `requires_action` exactly while a card is open, no text drawn twice or out of order; and at the end every
 * text drawn and every Desktop request answered; what is excused, by name, is in `_acp-session-quiet-exceptions.ts`.
 * Texts are counted where they fall, not by their words: a few words make every text, so a reply
 * often begins as the one before it began and two turns may say the same. And quiescence: once the transcript's last
 * model step is a reply, `agy` has read every prompt it was given, no card is open, and nothing arrives after the
 * reply but ACP lines (of any kind, number and order) said while the person's turn was still open, ACP's copy of the
 * reply, and cards `agy` asks and Desktop settles, Desktop has been told the turn ended (`idle`) within two settle
 * waits of the last of them. What ACP says once no turn is open begins a turn of `agy`'s own, checked the same way once
 * something has ended it: quiet after its text with no call open, the transcript's next reply, `agy`'s answer to the
 * prompt it held, a person's message, a Stop or an exit. A turn of thoughts or calls alone that none of these followed
 * stays open, as `agy` holds no prompt whose answer would end it (`A_THOUGHT_WITH_NO_PROMPT_HELD`). Run with no
 * transcript watched, the same holds once `agy` holds no prompt: nothing ACP alone says leaves Desktop told `running`.
 */

/** The bound in which a reply nothing but ACP follows has ended the turn. */
const QUIET_MS: number = 2 * SETTLE_WAIT_MS;
/** What may come after a reply without taking it back: ACP lines, a card `agy` asks and Desktop settles, an answer. */
const AFTER_A_REPLY: ReadonlySet<QuietOp["kind"]> = new Set([
  "update",
  "say",
  "echo",
  "ask",
  "answer",
  "finish",
]);

/** What a run found, and which of the model's operations and checks it reached. */
interface QuietFindings {
  readonly broken: readonly string[];
  /** How many quiet spells came where quiescence applied. */
  readonly checked: number;
  /** The names of the known violations the run showed, each excused. */
  readonly excused: readonly string[];
  /** The operations that took effect and the checks that had something to check. */
  readonly reached: ReadonlySet<string>;
  readonly trace: Trace;
}

interface QuietState extends QuietRun, OwnTurn {
  readonly found: Map<string, string>;
  readonly excused: Set<string>;
  readonly reached: Set<string>;
  checked: number;
  /** How many prompts `agy` had been given when the last operation was over. */
  promptsSeen: number;
}

function note(quiet: QuietState, at: string, violations: readonly QuietViolation[]): void {
  for (const violation of violations) {
    const name = `${violation.invariant}: ${violation.subject} (${violation.about ?? "-"})`;
    if (!quiet.found.has(name)) {
      quiet.found.set(name, `${at}: ${name}`);
    }
  }
}

function lastStateOf(quiet: QuietState): string | undefined {
  return desktopViewOf(quiet.run.world.trace).told;
}

/**
 * Whether nothing is left that could end a turn Desktop is shown running: with a transcript, a reply every prompt was
 * read before; without one, `agy` holding no prompt. Either way no card is open.
 */
function isWorkOver(quiet: QuietState): boolean {
  if (openCards(quiet.run).length > 0 || quiet.run.world.isInputClosed) {
    return false;
  }
  if (!quiet.hasTranscript) {
    return !(isHolding(quiet.run.world) || isAcpCallOpen(quiet.run.world.trace));
  }
  const given = givenCount(quiet);
  const isAllRead = given > 0 && quiet.readCount === given && quiet.readLaunch === liveIndex(quiet);
  return quiet.isAfterReply && !isOwnTurnOpen(quiet) && isAllRead && !isStopAwaited(quiet.run.world.trace);
}

function liveIndex(quiet: QuietState): number | undefined {
  return liveLaunch(quiet.run.world)?.index;
}

/** After two settle waits with nothing said: once nothing is left to end it, Desktop has been told the turn ended. */
async function passQuietly(quiet: QuietState, at: number): Promise<void> {
  await settle(quiet.run.world);
  quiet.clock.advance(QUIET_MS);
  await settle(quiet.run.world);
  if (!isWorkOver(quiet)) {
    return;
  }
  quiet.checked += 1;
  const state = lastStateOf(quiet);
  if (state !== undefined && state !== "idle") {
    note(quiet, `op ${at}`, [
      { invariant: QUIET_INVARIANTS.quiet, subject: `still ${state} two settle waits after the work ended` },
    ]);
  }
}

/** The operations only the quiet model has; every other is the session model's, applied as it applies them. */
const QUIET_ONLY: ReadonlySet<string> = new Set([
  "read",
  "work",
  "reply",
  "echo",
  "say",
  "start_session",
  "hang_up",
  "outwait",
  "waiting",
  "quiet",
]);

function isModelOp(op: QuietOp): op is ModelOp {
  return !QUIET_ONLY.has(op.kind);
}

/**
 * ACP sends a prompt's lines before its answer: once `agy` answered the newest prompt it was given, no late copy of a
 * reply can come, whether its transcript wrote the reply before the answer or after it.
 */
function oweNoCopy(quiet: QuietState): void {
  quiet.isEchoable = false;
  quiet.isReplyOwed = false;
}

/** `agy`'s own operations here: its transcript, and what it says or calls beyond the session model's. */
function applyAgentSide(quiet: QuietState, op: QuietOp): void {
  if (op.kind === "read") {
    readPrompts(quiet);
  } else if (op.kind === "work" || op.kind === "reply") {
    writeStep(quiet, op.kind === "reply");
    if (isNewestPromptAnswered(quiet.run.world.trace)) {
      oweNoCopy(quiet);
    }
  } else if (op.kind === "echo") {
    echoReply(quiet);
  } else if (op.kind === "say") {
    sayWord(quiet, op.word);
  } else if (op.kind === "start_session" || op.kind === "hang_up" || op.kind === "outwait") {
    applyOwnCardOp(quiet, op.kind);
  } else if (op.kind === "waiting" && !quiet.run.world.isInputClosed) {
    sayWaiting(quiet, op.isWaiting);
  }
}

function applySessionOp(quiet: QuietState, op: QuietOp): void {
  if (!isModelOp(op)) {
    applyAgentSide(quiet, op);
    return;
  }
  const exiting = liveIndex(quiet);
  const wasAnswered = isNewestPromptAnswered(quiet.run.world.trace);
  applyOp(quiet.run, op);
  if (op.kind === "exit" && exiting !== undefined) {
    hangUpStartSessions(quiet.bridge, exiting);
  }
  const said = quiet.run.world.trace.at(-1);
  if (op.kind === "update") {
    if (op.update === "agent_message_chunk" && said?.kind === "said") {
      quiet.streamed.push(said.text);
    }
    // What ACP said before a call is the call's step's: a later step records only what came after it.
    if (op.update === "tool_call") {
      quiet.streamed.length = 0;
    }
  }
  // A turn of `agy`'s own begun since was the answered prompt's work, and is over. An older prompt's answer closes neither.
  if (!wasAnswered && isNewestPromptAnswered(quiet.run.world.trace)) {
    oweNoCopy(quiet);
    quiet.isOwnTurnSaid = false;
  }
}

async function applyQuietOp(quiet: QuietState, op: QuietOp, at: number): Promise<void> {
  if (op.kind === "quiet") {
    await passQuietly(quiet, at);
  } else {
    // While ACP owes a reply's copy, `agy` says no words and thinks no thoughts: either could be that copy or the
    // ended turn's, which `agy`'s answer to the prompt it holds closes (`isReplyOwed`).
    if (!(quiet.isReplyOwed && (isTextOp(op) || isThoughtOp(op)))) {
      quiet.isAfterReply = (quiet.isAfterReply && AFTER_A_REPLY.has(op.kind)) || op.kind === "reply";
      noteOwnTurn(quiet, op);
      applySessionOp(quiet, op);
    }
    await settle(quiet.run.world);
  }
  if (quiet.run.world.promptCount > quiet.promptsSeen) {
    // What ACP streamed before `agy` was given a prompt was a step before it, never the reply to it.
    quiet.promptsSeen = quiet.run.world.promptCount;
    quiet.streamed.length = 0;
  }
  noteReached(quiet.reached, quiet.run.world, op);
  if (!quiet.run.world.isInputClosed) {
    note(quiet, `op ${at}`, stateViolations(quiet.run.world.trace));
  }
  note(
    quiet,
    `op ${at}`,
    textOnceViolations(quiet.run.world.trace, { isEnd: false, replies: quiet.replies }),
  );
}

/** The checks owed only by the end, with the one known violation excused by name. */
function noteEnd(quiet: QuietState): void {
  const { trace } = quiet.run.world;
  const end = [
    ...textOnceViolations(trace, { isEnd: true, replies: quiet.replies }),
    ...unansweredViolations(trace),
  ];
  const owed: QuietViolation[] = [];
  for (const violation of end) {
    const exception = exceptionFor(violation, trace);
    if (exception === undefined) {
      owed.push(violation);
    } else {
      quiet.excused.add(exception.name);
    }
  }
  note(quiet, "end", owed);
  if (trace.some((event) => event.kind === "said")) {
    quiet.reached.add("texts said");
  }
}

/**
 * Runs `ops` on a session Desktop has initialized, its transcript watched unless `hasTranscript` is false, its `agy`
 * reading what one before it was lost holding when `isLostCopyRead`: what broke, how often quiescence applied, the known
 * violations shown, and what the run reached.
 */
async function runQuietModel(
  ops: readonly QuietOp[],
  hasTranscript = true,
  isLostCopyRead = false,
): Promise<QuietFindings> {
  const quiet: QuietState = {
    ...startQuietRun(hasTranscript, isLostCopyRead),
    found: new Map(),
    excused: new Set(),
    reached: new Set(),
    checked: 0,
    isOwnTurnSaid: false,
    hasOwnTurnText: false,
    hasOwnTurnWords: false,
    recordWatch: { dedup: newDedup(), seenTo: 0, isPersonTurnOpen: false, isOwnTurnOpen: false },
    ownTurnFrom: 0,
    promptsSeen: 0,
  };
  initializeQuiet(quiet);
  await settle(quiet.run.world);
  for (const [at, op] of ops.entries()) {
    await applyQuietOp(quiet, op, at);
  }
  quiet.run.world.trace.push({ kind: "ops_end" });
  await closeAndSettle(quiet.run.world);
  hangUpStartSessions(quiet.bridge);
  await settle(quiet.run.world);
  noteEnd(quiet);
  const { checked, excused, reached } = quiet;
  return {
    broken: [...quiet.found.values(), ...quiet.bridge.failures],
    checked,
    excused: [...excused],
    reached,
    trace: quiet.run.world.trace,
  };
}

export type { QuietFindings };
export { runQuietModel };
