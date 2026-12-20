import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import type { PromptEnding, TraceEvent } from "./_acp-model-trace.ts";
import type { JsonRecord, WakeupWatchPort } from "./acp.types.ts";
import { arrayField, isJsonRecord } from "./acp-json.policy.ts";
import { bodyOfPrompt } from "./acp-prompt-read-match.policy.ts";

/*
 * What `agy` reads of the prompts it is given, in the session model, as agy 1.5.32 was seen to. It reads a prompt it
 * took when the step it is in ends, after every prompt it took before it, and writes the read to its transcript as a
 * step of its own, which the translator watches. A read may be one `agy` cut short: it holds the start of the text and
 * no closing mark. How much of a text such a read keeps is not measured; the model's texts are short, and its cut read
 * holds the whole text, unclosed, so a cut read too short to tell two texts apart is not modelled. Answering a
 * prompt is not reading it: one steered over is answered at once and read later. A prompt `agy` had not read when it
 * was stopped (`session/cancel`) it keeps, and reads first with the next prompt it takes (agy 1.5.32, seen in four
 * runs). Whether the next `agy`, resuming the same conversation as every launch of the model does, reads first the
 * prompts one that exited or whose channel closed had not read is not known from a real `agy`: a run is drawn each way
 * (`isLostCopyRead`). Finishing its turn, `agy` has read every prompt it took; that read may reach the transcript only
 * after the turn, so it is not written.
 */

interface TakenPrompt {
  readonly launch: number;
  readonly prompt: number;
  /** The text the read holds: every text block of the prompt, joined. */
  readonly body: string;
}

interface ModelReads {
  /** Prompts `agy` took and has not read, in the order it reads them. */
  readonly unread: TakenPrompt[];
  /** Prompts `agy` was stopped holding unread, which it reads with the next prompt it takes. */
  readonly kept: TakenPrompt[];
  /** Whether an `agy` reads first what one before it on the conversation had not read when it was lost: not known. */
  readonly isLostCopyRead: boolean;
  readonly port: WakeupWatchPort;
  emit(step: Parameters<ReturnType<typeof createFakeWakeupWatch>["emit"]>[0]): void;
}

function createModelReads(isLostCopyRead: boolean): ModelReads {
  const watch = createFakeWakeupWatch();
  return { unread: [], kept: [], isLostCopyRead, port: watch.port, emit: watch.emit };
}

/** `agy` took a prompt on `launch`: what it kept unread comes first, then this one. */
function noteTaken(
  reads: ModelReads,
  launch: number,
  taken: { readonly prompt: number; readonly params: JsonRecord },
): void {
  for (const kept of reads.kept.splice(0)) {
    reads.unread.push({ ...kept, launch });
  }
  const blocks = arrayField(taken.params, "prompt").filter(isJsonRecord);
  reads.unread.push({ launch, prompt: taken.prompt, body: bodyOfPrompt(blocks) });
}

/** `agy` on `launch` was stopped: what it had not read it keeps. */
function keepUnread(reads: ModelReads, launch: number): void {
  const held = reads.unread.filter((taken) => taken.launch === launch);
  reads.unread.splice(0, reads.unread.length, ...reads.unread.filter((taken) => taken.launch !== launch));
  reads.kept.push(...held);
}

/** `agy` on `launch` exited or was closed: the next `agy` reads what it had not read, or never (`isLostCopyRead`). */
function loseUnread(reads: ModelReads, launch: number): void {
  if (reads.isLostCopyRead) {
    keepUnread(reads, launch);
    return;
  }
  reads.unread.splice(0, reads.unread.length, ...reads.unread.filter((taken) => taken.launch !== launch));
}

/** `agy` on `launch` finished its turn, having read all it took. */
function forgetUnread(reads: ModelReads, launch: number): void {
  reads.unread.splice(0, reads.unread.length, ...reads.unread.filter((taken) => taken.launch !== launch));
}

/** `agy` failed these prompts: it does not hold them. */
function forgetPrompts(reads: ModelReads, failed: readonly { readonly prompt: number }[]): void {
  const prompts = new Set(failed.map(({ prompt }) => prompt));
  reads.unread.splice(0, reads.unread.length, ...reads.unread.filter((taken) => !prompts.has(taken.prompt)));
}

/**
 * `agy` on `launch` ended the prompts it was running (`running`) so (`ending`). Stopped, it keeps what it had not read;
 * done, it has read all; failed, it does not hold the prompts it failed, as a refusal says (`agy` was never seen to
 * fail a prompt it took).
 */
function settleReads(
  reads: ModelReads,
  launch: number,
  ended: { readonly ending: PromptEnding; readonly running: readonly { readonly prompt: number }[] },
): void {
  if (ended.ending === "cancelled") {
    keepUnread(reads, launch);
  } else if (ended.ending === "done") {
    forgetUnread(reads, launch);
  } else if (ended.ending === "refused") {
    forgetPrompts(reads, ended.running);
  }
}

/**
 * The copies `agy` on `launch` holds that an `agy` before it on the conversation was given and kept unread (none of
 * `own`, the prompts this one was given), taken out as read: it reads them first with the next prompt it takes.
 */
function takeKeptCopies(reads: ModelReads, launch: number, own: readonly number[]): readonly string[] {
  const kept = reads.unread.filter((taken) => taken.launch === launch && !own.includes(taken.prompt));
  reads.unread.splice(0, reads.unread.length, ...reads.unread.filter((taken) => !kept.includes(taken)));
  return kept.map((taken) => taken.body);
}

/** `agy` on `launch` reads the first prompt it has not read, and its transcript shows it. */
function readNext(
  reads: ModelReads,
  trace: TraceEvent[],
  read: { readonly launch: number; readonly isCut: boolean },
): void {
  const at = reads.unread.findIndex((unread) => unread.launch === read.launch);
  if (at < 0) {
    return;
  }
  const [taken] = reads.unread.splice(at, 1);
  if (taken === undefined) {
    return;
  }
  trace.push({ kind: "read", launch: read.launch, prompt: taken.prompt, isCut: read.isCut });
  if (read.isCut) {
    reads.emit({ kind: "user_input", content: `<USER_REQUEST>\n${taken.body}`, isTruncated: true });
    return;
  }
  reads.emit({ kind: "user_input", content: `<USER_REQUEST>\n${taken.body}\n</USER_REQUEST>` });
}

export type { ModelReads };
export { createModelReads, forgetPrompts, loseUnread, noteTaken, readNext, settleReads, takeKeptCopies };
