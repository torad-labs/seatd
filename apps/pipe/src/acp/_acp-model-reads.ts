import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import type { JsonRecord, WakeupWatchPort } from "./acp.types.ts";
import { arrayField, isJsonRecord } from "./acp-json.policy.ts";
import { bodyOfPrompt } from "./acp-prompt-read-match.policy.ts";

/*
 * What `agy` reads of the messages it is given, in the session model. It reads one when the step it is in ends, after
 * every message it was given before, and writes the read to its transcript as a step of its own, which the translator
 * watches. A read may be one `agy` cut short: it holds the start of the text and no closing mark. How much of a text
 * such a read keeps is not measured; the model's texts are short, and its cut read holds the whole text, unclosed, so a
 * cut read too short to tell two texts apart is not modelled. An `agy` whose turn is over holds nothing unread: one that
 * finished had read it all, though that read may reach the transcript only after the turn, so it is not written; one
 * that was stopped, failed or was lost has let go of what it had not read, which the session still has to give.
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
  readonly port: WakeupWatchPort;
  emit(step: Parameters<ReturnType<typeof createFakeWakeupWatch>["emit"]>[0]): void;
}

function createModelReads(): ModelReads {
  const watch = createFakeWakeupWatch();
  return { unread: [], port: watch.port, emit: watch.emit };
}

/** `agy` took a prompt on `launch`. */
function noteTaken(
  reads: ModelReads,
  launch: number,
  taken: { readonly prompt: number; readonly params: JsonRecord },
): void {
  const blocks = arrayField(taken.params, "prompt").filter(isJsonRecord);
  reads.unread.push({ launch, prompt: taken.prompt, body: bodyOfPrompt(blocks) });
}

/** The turn of `agy` on `launch` is over, or `agy` is: nothing is left there for it to read. */
function forgetUnread(reads: ModelReads, launch: number): void {
  reads.unread.splice(0, reads.unread.length, ...reads.unread.filter((taken) => taken.launch !== launch));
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
export { createModelReads, forgetUnread, noteTaken, readNext };
