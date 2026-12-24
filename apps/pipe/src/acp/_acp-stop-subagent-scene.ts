import { toldOf, unaskedFaults } from "./_acp-stop-claims.ts";
import { startJob } from "./_acp-stop-commands.ts";
import { isPlainError, isSuccess, listsFrom, replyTo, type StopReply } from "./_acp-stop-frames.ts";
import { notingCommand } from "./_acp-stop-jobs.ts";
import { agyState, control, type Session, type Started, stopReply } from "./_acp-stop-scene.ts";
import { cancelsOf, spawnSubagent, subagentSteps } from "./_acp-stop-session-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord } from "./acp-json.policy.ts";

/*
 * Stop of a subagent's row, as a product test drives it (`acp-stop-product-subagent.integration.test.ts`). A subagent
 * learns that it is to go no further at its next step, and only then has it ended. The stand-in runs one that goes on
 * by itself, and tells its end twice, or one that takes no step until the test cues it (`_acp-fake-agy-subagents.ts`).
 * Desktop ends a row the moment its Stop is answered with success, so the answer is held to what `agy` had told by
 * then, and the rest of the session's work, another subagent and a command, to having been left alone.
 */

const REVIEWER = "22222222-2222-4222-8222-222222222222";
const WRITER = "33333333-3333-4333-8333-333333333333";

/** A subagent the stand-in runs, with Desktop's row for it. */
interface Subagent {
  readonly name: string;
  readonly conversation: string;
  readonly row: string;
}

interface SubagentSpec {
  readonly name: string;
  readonly callId: string;
  readonly conversation: string;
  readonly prompt: string;
  /** It goes on by itself; otherwise it takes no step until it is cued. */
  readonly isBusy: boolean;
}

/** What runs in the session when Stop is pressed: the subagent it is pressed on, another, and a command. */
interface Crew {
  readonly target: Subagent;
  readonly sibling: Subagent;
  readonly job: Started;
  /** Where Desktop's frames stood before any Stop was pressed. */
  readonly from: number;
}

/** A Stop pressed on a subagent while `agy` has told nothing of its end. */
interface UnconfirmedStop {
  readonly crew: Crew;
  readonly requestId: string;
}

/** `agy` starts a subagent in a conversation of its own. */
async function runSubagent(session: Session, spec: SubagentSpec): Promise<Subagent> {
  const { name, callId, conversation, prompt, isBusy } = spec;
  const { row, step } = await spawnSubagent(session, { callId, prompt });
  const agy = await session.world.agy();
  await agy.cue({ cue: "subagent", step, conversation, prompt, isBusy });
  return { name, conversation, row };
}

/**
 * A command that notes any signal it is sent, a subagent that works on, and the subagent Stop will be pressed on, which
 * works on too when it `isBusy`.
 */
async function startCrew(session: Session, isBusy: boolean): Promise<Crew> {
  const job = await startJob(session, { name: "builder", command: notingCommand(session.world) });
  const sibling = await runSubagent(session, {
    name: "the writer",
    callId: "sub-docs",
    conversation: WRITER,
    prompt: "Write the docs",
    isBusy: true,
  });
  const target = await runSubagent(session, {
    name: "the reviewer",
    callId: "sub-review",
    conversation: REVIEWER,
    prompt: "Review the changes",
    isBusy,
  });
  return { target, sibling, job, from: session.world.frames.length };
}

/** How often the subagent has told its end. */
async function endsTold(session: Session, subagent: Subagent): Promise<number> {
  const known = arrayField(await agyState(session), "subagents")
    .filter(isJsonRecord)
    .find((candidate) => candidate.conversation === subagent.conversation);
  return Number(known?.timesEnded);
}

/** The subagent takes its next step: it ends there when it is to go no further, and tells its end again when it had. */
async function takesStep(session: Session, subagent: Subagent): Promise<void> {
  await subagentSteps(session, subagent.conversation);
}

/**
 * Names what the Stop did to the work it was not pressed on. The command was neither ended nor signalled, the other
 * subagent was not told to go no further, and neither row was told an end or left out of a list Desktop was sent.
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
  for (const stray of (await cancelsOf(session)).filter((id) => id !== target.conversation)) {
    faults.push(`the subagent of ${stray} was told to go no further, and Stop was not pressed on it`);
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
  if ((await endsTold(session, target)) > 0) {
    faults.push(`${target.name}'s end had been told: this Stop is not one agy left unconfirmed`);
  }
  return faults;
}

export type { Crew };
export { bystanderFaults, endsTold, startCrew, takesStep, unconfirmedFaults };
