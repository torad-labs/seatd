import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import type { WakeupTranscriptStep } from "./acp.types.ts";
import { wholeStepFromTail } from "./acp-transcript-full.policy.ts";
import { isChatQuestionStep } from "./acp-wakeup.policy.ts";

/*
 * Resolves a truncated `agy` transcript step (reply, checkpoint, input or chat answer) against
 * `transcript_full.jsonl`. Because `agy` appends `transcript.jsonl` right before flushing `transcript_full.jsonl`, a
 * directory watch waking on `transcript.jsonl` can look before the full line lands; bounded backoff waits briefly for
 * that flush before falling back to the truncated step.
 */

const DEFAULT_FULL_WAIT_MS = 1000;
const INITIAL_FULL_RETRY_MS = 5;
const FULL_RETRY_BACKOFF = 2;
const MAX_FULL_RETRY_MS = 50;
const FULL_TRANSCRIPT_TAIL_BYTES = 4_194_304;
const decoder = new TextDecoder();

interface FullStepReader {
  readonly agy: AgyState;
  readonly sessionId: string;
  readonly fullWaitMs: number;
  isStopped(): boolean;
  onError(error: unknown): void;
}

function isCutStep(step: WakeupTranscriptStep): boolean {
  if (step.stepIndex === undefined) {
    return false;
  }
  if (step.kind === "planner") {
    return step.isTruncated === true && step.isDiscarded !== true;
  }
  if (step.kind === "checkpoint" || step.kind === "user_input") {
    return step.isTruncated === true;
  }
  return step.kind === "tool_result" && step.isTruncated === true && isChatQuestionStep(step);
}

async function tryWholeStepOnce(
  reader: FullStepReader,
  step: WakeupTranscriptStep,
): Promise<WakeupTranscriptStep> {
  try {
    const slice = await reader.agy.whole.readTranscript(reader.sessionId, {
      tail: FULL_TRANSCRIPT_TAIL_BYTES,
    });
    if (slice !== undefined) {
      return wholeStepFromTail(step, decoder.decode(slice.bytes));
    }
  } catch (error: unknown) {
    reader.onError(error);
  }
  return step;
}

async function awaitWholeStep(
  reader: FullStepReader,
  step: WakeupTranscriptStep,
  retry: { readonly deadlineMs: number; readonly delayMs: number },
): Promise<WakeupTranscriptStep> {
  const resolved = await tryWholeStepOnce(reader, step);
  const remainingMs = retry.deadlineMs - Date.now();
  if (!isCutStep(resolved) || reader.isStopped() || remainingMs <= 0) {
    return resolved;
  }
  await Bun.sleep(Math.min(retry.delayMs, MAX_FULL_RETRY_MS, remainingMs));
  if (reader.isStopped()) {
    return resolved;
  }
  return awaitWholeStep(reader, step, {
    deadlineMs: retry.deadlineMs,
    delayMs: Math.min(retry.delayMs * FULL_RETRY_BACKOFF, MAX_FULL_RETRY_MS),
  });
}

function resolveWholeStep(reader: FullStepReader, step: WakeupTranscriptStep): Promise<WakeupTranscriptStep> {
  if (!isCutStep(step)) {
    return Promise.resolve(step);
  }
  return awaitWholeStep(reader, step, {
    deadlineMs: Date.now() + reader.fullWaitMs,
    delayMs: INITIAL_FULL_RETRY_MS,
  });
}

export type { FullStepReader };
export { DEFAULT_FULL_WAIT_MS, resolveWholeStep };
