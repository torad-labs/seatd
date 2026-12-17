import fc from "fast-check";
import { type ManualPipeTimer, manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { SESSION_UPDATES } from "./_acp-agent-surface-rows.ts";
import { controlLine } from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { framesOf } from "./_acp-model-trace.ts";
import { closeAndSettle, isHolding, liveLaunch, settle, startModelSession } from "./_acp-model-world.ts";
import { applyOp, type ModelRun, openCards } from "./_acp-session-model.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";

/*
 * The session model with `agy`'s transcript and the clock a turn waits on, for one invariant, quiescence: once the
 * transcript's last model step is a reply, `agy` has read every prompt it was given, no card is open, and nothing
 * arrives after the reply but ACP lines (of any kind, number and order) and cards `agy` asks and Desktop settles,
 * Desktop has been told the turn ended (`idle`) within two settle waits of the last of them. Run with no transcript
 * watched, the same holds once `agy` holds no prompt: nothing ACP alone says leaves Desktop told `running`. Its
 * operations are those of the session model that bear on where a turn ends (messages, every kind of ACP update,
 * cards and their answers, `agy` ending its prompt, Desktop saying a message waits or no longer does), and `agy`'s
 * transcript: it reads its prompts, works a step with a command and its result, or replies with what ACP streamed of
 * the reply; and time passing with nothing said. The session model's own draw is left as it is, so the seeds it
 * printed still replay.
 */

/** The settle wait after a reply, on the run's clock. */
const SETTLE_WAIT_MS = 2000;
/** The bound in which a reply nothing but ACP follows has ended the turn. */
const QUIET_MS: number = 2 * SETTLE_WAIT_MS;
const OFTEN = 4;
const SOMETIMES = 2;
const CARD_METHODS = ["session/request_permission", "elicitation/create"] as const;
/** What may come after a reply without taking it back: ACP lines, and a card `agy` asks and Desktop settles. */
const AFTER_A_REPLY: ReadonlySet<QuietOp["kind"]> = new Set(["update", "ask", "answer"]);

type QuietOp =
  | ModelOp
  /** `agy`'s transcript records that it read every prompt it was given and had not read yet. */
  | { readonly kind: "read" }
  /** `agy`'s transcript records a step that runs a command, and the command's result. */
  | { readonly kind: "work" }
  /** `agy`'s transcript records its reply: a step with no call. */
  | { readonly kind: "reply" }
  /** Desktop says a person's message waits, or no longer does. */
  | { readonly kind: "waiting"; readonly isWaiting: boolean }
  /** Nothing arrives on either channel for two settle waits. */
  | { readonly kind: "quiet" };

const quietOpArb: fc.Arbitrary<QuietOp> = fc.oneof(
  { weight: OFTEN, arbitrary: fc.constant({ kind: "user" as const }) },
  {
    weight: OFTEN,
    arbitrary: fc.record({
      kind: fc.constant("update" as const),
      update: fc.constantFrom(...SESSION_UPDATES.keys()),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("ask" as const),
      method: fc.constantFrom(...CARD_METHODS),
      isIdReused: fc.constant(false),
    }),
  },
  {
    weight: SOMETIMES,
    arbitrary: fc.record({ kind: fc.constant("answer" as const), pick: fc.nat(), isAllowed: fc.boolean() }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "finish" as const, end: "end_turn" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "deliver" as const }) },
  { weight: OFTEN, arbitrary: fc.constant({ kind: "read" as const }) },
  { weight: SOMETIMES, arbitrary: fc.constant({ kind: "work" as const }) },
  { weight: OFTEN, arbitrary: fc.constant({ kind: "reply" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("waiting" as const), isWaiting: fc.boolean() }) },
  { weight: OFTEN, arbitrary: fc.constant({ kind: "quiet" as const }) },
);

interface QuietRun {
  readonly run: ModelRun;
  readonly clock: ManualPipeTimer;
  readonly transcript: ReturnType<typeof createFakeWakeupWatch>;
  /** How many of the live `agy`'s prompts its transcript says it read. */
  readCount: number;
  /** Whether the transcript's last step is a reply and only ACP lines and time came after it. */
  isAfterReply: boolean;
  /** What ACP streamed of `agy`'s reply since the transcript's last step: the reply the transcript then records. */
  streamed: string;
  serial: number;
  readonly broken: string[];
  /** How many quiet spells came where the invariant applied: a run that never reaches one shows nothing. */
  checked: number;
  /** Whether `agy`'s transcript is watched; without it, only a prompt's answer ends a turn. */
  readonly hasTranscript: boolean;
}

function startQuietRun(hasTranscript: boolean): QuietRun {
  const clock = manualPipeTimer();
  const transcript = createFakeWakeupWatch();
  const world = startModelSession(undefined, {
    ...(hasTranscript && { wakeupWatch: transcript.port }),
    turnTimer: clock,
    replySettleMs: SETTLE_WAIT_MS,
  });
  const run: ModelRun = { world, messages: [], controls: [], lastAgentId: undefined, serial: 0 };
  return {
    run,
    clock,
    transcript,
    readCount: 0,
    isAfterReply: false,
    streamed: "",
    serial: 0,
    broken: [],
    checked: 0,
    hasTranscript,
  };
}

function givenCount(quiet: QuietRun): number {
  const launch = liveLaunch(quiet.run.world);
  if (launch === undefined) {
    return 0;
  }
  return promptCalls(launch.agent).length;
}

function readPrompts(quiet: QuietRun): void {
  const launch = liveLaunch(quiet.run.world);
  if (launch === undefined) {
    return;
  }
  const given = promptCalls(launch.agent).length;
  for (let nth = quiet.readCount + 1; nth <= given; nth += 1) {
    quiet.transcript.emit(readStepOf(launch.agent, nth));
  }
  quiet.readCount = given;
}

/** `agy` writes a step. A reply holds what ACP streamed of it, as `agy`'s do, or words of its own if ACP said none. */
function writeStep(quiet: QuietRun, isReply: boolean): void {
  quiet.serial += 1;
  let content = quiet.streamed;
  quiet.streamed = "";
  if (isReply) {
    if (content.length === 0) {
      content = `[reply ${quiet.serial}]`;
    }
    quiet.transcript.emit({ kind: "planner", thinking: "", content, toolCalls: [], usage: undefined });
    return;
  }
  const call = { name: "run_command", input: wireObject([["CommandLine", `make step-${quiet.serial}`]]) };
  quiet.transcript.emit({ kind: "planner", thinking: "", content: "", toolCalls: [call], usage: undefined });
  quiet.transcript.emit({
    kind: "tool_result",
    status: "DONE",
    content: "done",
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  });
}

function sayWaiting(quiet: QuietRun, isWaiting: boolean): void {
  quiet.serial += 1;
  const id = `waiting-${quiet.serial}`;
  const request: JsonRecord = { subtype: "set_message_waiting", waiting: isWaiting };
  quiet.run.world.trace.push({ kind: "control", id, request });
  quiet.run.world.stdin.push(controlLine(id, request));
}

function lastStateOf(quiet: QuietRun): string | undefined {
  return framesOf(quiet.run.world.trace)
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"))
    .at(-1);
}

/**
 * Whether nothing is left that could end a turn Desktop is shown running: with a transcript, a reply every prompt was
 * read before; without one, `agy` holding no prompt. Either way no card is open.
 */
function isWorkOver(quiet: QuietRun): boolean {
  if (openCards(quiet.run).length > 0 || quiet.run.world.isInputClosed) {
    return false;
  }
  if (!quiet.hasTranscript) {
    return !isHolding(quiet.run.world);
  }
  const given = givenCount(quiet);
  return quiet.isAfterReply && given > 0 && quiet.readCount === given;
}

/** After two settle waits with nothing said: once nothing is left to end it, Desktop has been told the turn ended. */
async function passQuietly(quiet: QuietRun, at: number): Promise<void> {
  await settle(quiet.run.world);
  quiet.clock.advance(QUIET_MS);
  await settle(quiet.run.world);
  if (!isWorkOver(quiet)) {
    return;
  }
  quiet.checked += 1;
  const state = lastStateOf(quiet);
  if (state !== undefined && state !== "idle") {
    quiet.broken.push(
      `op ${at}: Desktop still shows "${state}" two settle waits after the work it shows ended`,
    );
  }
}

async function applyQuietOp(quiet: QuietRun, op: QuietOp, at: number): Promise<void> {
  if (op.kind === "quiet") {
    await passQuietly(quiet, at);
    return;
  }
  quiet.isAfterReply = (quiet.isAfterReply && AFTER_A_REPLY.has(op.kind)) || op.kind === "reply";
  if (op.kind === "read") {
    readPrompts(quiet);
  } else if (op.kind === "work" || op.kind === "reply") {
    writeStep(quiet, op.kind === "reply");
  } else if (op.kind === "waiting") {
    sayWaiting(quiet, op.isWaiting);
  } else {
    applyOp(quiet.run, op);
    noteStreamed(quiet, op);
  }
  await settle(quiet.run.world);
}

function noteStreamed(quiet: QuietRun, op: QuietOp): void {
  const said = quiet.run.world.trace.at(-1);
  if (op.kind === "update" && op.update === "agent_message_chunk" && said?.kind === "said") {
    quiet.streamed += said.text;
  }
}

/**
 * Runs `ops` on a session Desktop has initialized, its transcript watched unless `hasTranscript` is false: where
 * quiescence broke, and how often it applied.
 */
async function runQuietModel(
  ops: readonly QuietOp[],
  hasTranscript = true,
): Promise<{ readonly broken: readonly string[]; readonly checked: number }> {
  const quiet = startQuietRun(hasTranscript);
  applyOp(quiet.run, { kind: "initialize" });
  await settle(quiet.run.world);
  for (const [at, op] of ops.entries()) {
    await applyQuietOp(quiet, op, at);
  }
  await closeAndSettle(quiet.run.world);
  return { broken: quiet.broken, checked: quiet.checked };
}

export type { QuietOp };
export { quietOpArb, runQuietModel };
