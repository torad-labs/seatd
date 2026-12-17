import { toldOf, unaskedFaults } from "./_acp-stop-claims.ts";
import { startJob } from "./_acp-stop-commands.ts";
import { isPlainError, isSuccess, listsFrom, replyTo, type StopReply } from "./_acp-stop-frames.ts";
import { notingCommand } from "./_acp-stop-jobs.ts";
import { agyState, control, type Session, type Started, stopReply } from "./_acp-stop-scene.ts";
import { cancelsOf, spawnSubagent } from "./_acp-stop-session-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, wireObject } from "./acp-json.policy.ts";

/*
 * Stop of a subagent's row, as a product test drives it (`acp-stop-product-subagent.integration.test.ts`). Only
 * `agy` can tell that a subagent ended, so the stand-in runs each one under a script: it tells the end the moment it
 * is cancelled, tells it more than once, or tells nothing until the test cues it (`_acp-fake-agy-subagents.ts`).
 * Desktop ends a row the moment its Stop is answered with success, so the answer is held to what `agy` had told by
 * then, and the rest of the session's work, another subagent and a command, to having been left alone.
 */

const REVIEWER = "22222222-2222-4222-8222-222222222222";
const WRITER = "33333333-3333-4333-8333-333333333333";

/** A subagent the stand-in runs, with Desktop's row for it. */
interface Subagent {
  readonly name: string;
  readonly callId: string;
  readonly conversationId: string;
  readonly row: string;
}

interface SubagentSpec {
  readonly name: string;
  readonly callId: string;
  readonly conversationId: string;
  readonly prompt: string;
  /** How many times it tells its end the moment it is cancelled; none, to tell nothing until it is cued. */
  readonly confirmsOnCancel: number;
}

/** What runs in the session when Stop is pressed: the subagent it is pressed on, another, and a command. */
interface Crew {
  readonly target: Subagent;
  readonly sibling: Subagent;
  readonly job: Started;
  /** Where Desktop's frames stood before any Stop was pressed. */
  readonly from: number;
  /** How many cancels `agy` had been sent by then: the session cancels its own setup notice as it opens. */
  readonly cancels: number;
}

/** A Stop pressed on a subagent while `agy` has told nothing of its end. */
interface UnconfirmedStop {
  readonly crew: Crew;
  readonly requestId: string;
}

/** `agy` spawns a subagent, begins its transcript and names its conversation over ACP; it runs under its script. */
async function runSubagent(session: Session, spec: SubagentSpec): Promise<Subagent> {
  const { name, callId, conversationId, prompt, confirmsOnCancel } = spec;
  const row = await spawnSubagent(session, { callId, prompt });
  const agy = await session.world.agy();
  const record = wireObject([
    ["step_index", 0],
    ["type", "USER_INPUT"],
    ["content", prompt],
  ]);
  await agy.cue({ cue: "transcript", sessionId: conversationId, record });
  await agy.cue({ cue: "subagent", callId, conversationId, confirmsOnCancel });
  return { name, callId, conversationId, row };
}

/**
 * A command that notes any signal it is sent, a subagent that would tell its end if it were cancelled, and the
 * subagent Stop will be pressed on, which tells its end `confirmsOnCancel` times the moment it is cancelled.
 */
async function startCrew(session: Session, confirmsOnCancel: number): Promise<Crew> {
  const job = await startJob(session, { name: "builder", command: notingCommand(session.world) });
  const sibling = await runSubagent(session, {
    name: "the writer",
    callId: "sub-docs",
    conversationId: WRITER,
    prompt: "Write the docs",
    confirmsOnCancel: 1,
  });
  const target = await runSubagent(session, {
    name: "the reviewer",
    callId: "sub-review",
    conversationId: REVIEWER,
    prompt: "Review the changes",
    confirmsOnCancel,
  });
  const cancels = (await cancelsOf(session)).length;
  return { target, sibling, job, from: session.world.frames.length, cancels };
}

function countOf(record: JsonRecord | undefined, key: string): number {
  const count = record?.[key];
  if (typeof count === "number") {
    return count;
  }
  return 0;
}

/** How often `agy` was sent a cancel for the subagent, and how often it has told the subagent's end. */
async function sentTo(
  session: Session,
  subagent: Subagent,
): Promise<{ readonly cancels: number; readonly confirmations: number }> {
  const known = arrayField(await agyState(session), "subagents")
    .filter(isJsonRecord)
    .find((candidate) => candidate.conversationId === subagent.conversationId);
  return { cancels: countOf(known, "cancels"), confirmations: countOf(known, "confirmations") };
}

/** Waits for the subagent's cancel to have reached `agy`. */
async function cancelled(session: Session, subagent: Subagent): Promise<void> {
  await session.world.until({
    what: `agy cancelling ${subagent.name}`,
    settled: async () => (await sentTo(session, subagent)).cancels > 0,
  });
}

/** `agy` tells the subagent's end now: late when nothing was told yet, and over again when it was. */
async function tellEnd(session: Session, subagent: Subagent): Promise<void> {
  const agy = await session.world.agy();
  await agy.cue({ cue: "confirm", conversationId: subagent.conversationId });
}

/**
 * Names what the Stop did to the work it was not pressed on. The command was neither ended nor signalled, the other
 * subagent was never cancelled, neither row was told an end or left out of a list Desktop was sent, and since the
 * crew began `agy` was sent no cancel but for the subagent Stop was pressed on.
 */
async function bystanderFaults(session: Session, crew: Crew): Promise<readonly string[]> {
  const { target, sibling, job } = crew;
  const faults = [...(await unaskedFaults(session, job.job))];
  const lists = listsFrom(session.world.frames, crew.from);
  for (const [name, row] of [
    [sibling.name, sibling.row],
    [job.job.name, job.row],
  ] as const) {
    const told = toldOf(session, row);
    if (told.length > 0) {
      faults.push(`${name} was told ${told.join(", ")} with no Stop pressed on it`);
    }
    if (lists.some((list) => !list.includes(row))) {
      faults.push(`${name}'s row was left out of a list Desktop was sent`);
    }
  }
  if ((await sentTo(session, sibling)).cancels > 0) {
    faults.push(`${sibling.name} was cancelled with no Stop pressed on it`);
  }
  const sent = (await cancelsOf(session)).slice(crew.cancels);
  for (const stray of sent.filter((id) => id !== target.conversationId)) {
    faults.push(`agy was sent a cancel for ${stray}, which Stop was not pressed on`);
  }
  return faults;
}

/** What is wrong in the answer itself, given while `agy` had told nothing of the subagent's end. */
function answerFaults(
  name: string,
  answered: { readonly frame: JsonRecord; readonly reply: StopReply },
): string[] {
  const { frame, reply } = answered;
  if (isSuccess(frame)) {
    return [`${name}'s Stop was answered with success while agy had told nothing of its end`];
  }
  if (reply.kind === "gone") {
    return [`${name}'s Stop was answered as no longer running while it ran: ${reply.said}`];
  }
  if (!isPlainError(frame)) {
    return [`${name}'s Stop was refused with a code, as though it could never be stopped`];
  }
  return [];
}

/**
 * Names what is wrong in how a Stop was answered while `agy` had told nothing of the subagent's end. It is refused
 * with a plain error, never answered with success or as gone; the row is told no end, is in every list Desktop was
 * sent since Stop was first pressed, and is listed again after the refusal, which is how Desktop learns it still
 * runs.
 */
async function unconfirmedFaults(session: Session, pressed: UnconfirmedStop): Promise<readonly string[]> {
  const { target } = pressed.crew;
  const { frames } = session.world;
  const reply = await stopReply(session, pressed.requestId);
  // A second control is answered after the Stop, so that what the product wrote right after its answer was read.
  await control(session, { subtype: "mcp_status" });
  const frame = replyTo(frames, pressed.requestId) ?? {};
  const faults = answerFaults(target.name, { frame, reply });
  const told = toldOf(session, target.row);
  if (told.length > 0) {
    faults.push(`${target.name} was told ${told.join(", ")} while agy had told nothing of its end`);
  }
  if (listsFrom(frames, pressed.crew.from).some((list) => !list.includes(target.row))) {
    faults.push(`${target.name}'s row was left out of a list Desktop was sent while it ran`);
  }
  if (
    !(isSuccess(frame) || listsFrom(frames, frames.indexOf(frame)).some((list) => list.includes(target.row)))
  ) {
    faults.push(`${target.name}'s row was not listed again after its Stop was refused`);
  }
  if ((await sentTo(session, target)).confirmations > 0) {
    faults.push(`${target.name}'s end had been told: this Stop is not one agy left unconfirmed`);
  }
  return faults;
}

export type { Crew };
export { bystanderFaults, cancelled, sentTo, startCrew, tellEnd, unconfirmedFaults };
