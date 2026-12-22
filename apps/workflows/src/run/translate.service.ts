import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { Json, Output, WorkflowTranslator } from "@seatd/workflow/plan";
import { validOutput } from "@seatd/workflow/verify";
import { hostLines, hostLinesOnce, type Lines } from "./artifact.adapter.ts";

/*
 * A workflow's own translator program: a pure reducer over a pipe's frames, which publishes facts of its own names.
 * What it answers for each frame is committed with that frame's cursor, so a coordinator that stops between any two
 * frames goes on with the state the next one is due. A derived fact is marked `inferred`: it can wake a wait and be
 * read, and is never what proves an input entered, a turn ended or a prompt opened.
 */

const ATTEMPTS = 3;
const TIMEOUT_MS = 30_000;
const ANSWER_LIMIT = 16_777_216;
const STATE_LIMIT = 65_536;
const ONCE = "the workflow translator must answer once for each frame";

interface Translated {
  /** Absent: the state before this frame stands. */
  readonly state?: Json;
  readonly events: readonly Output[];
}
interface Batch {
  readonly state: Json;
  readonly frames: readonly PipeStreamV2Frame[];
}

function isJson(value: unknown): value is Json {
  return validOutput({ value: "json" }, { value });
}

function eventsOf(translator: WorkflowTranslator, frame: PipeStreamV2Frame, facts: unknown): Output[] {
  if (!Array.isArray(facts)) {
    throw new Error("the workflow translator must answer with a list of facts");
  }
  const { source, child, seq, at } = frame;
  return facts.map((entry: unknown) => {
    if (
      entry === null ||
      typeof entry !== "object" ||
      !("fact" in entry && typeof entry.fact === "string") ||
      !("payload" in entry && validOutput({}, entry.payload)) ||
      translator.derives?.includes(entry.fact) !== true
    ) {
      throw new Error("the workflow translator published a fact it does not declare");
    }
    return { source, child, seq, at, fact: entry.fact, evidence: "inferred", payload: entry.payload };
  });
}

function stepOf(translator: WorkflowTranslator, frame: PipeStreamV2Frame, answer: unknown): Translated {
  if (answer === null || typeof answer !== "object" || !("facts" in answer)) {
    throw new Error("invalid workflow translator answer");
  }
  const events = eventsOf(translator, frame, answer.facts);
  if (!("state" in answer)) {
    return { events };
  }
  const { state } = answer;
  if (!isJson(state) || JSON.stringify(state).length > STATE_LIMIT) {
    throw new Error("the workflow translator's state must be JSON of at most 64 KiB");
  }
  return { state, events };
}

/** The first frames of a batch, as far as they could be read, and why no further. */
interface Reading {
  readonly steps: readonly Translated[];
  readonly failure?: Error;
}

/** Each frame is judged alone and in order: nothing said or done at a later one changes what an earlier one gave. */
function readingOf(
  translator: WorkflowTranslator,
  frames: readonly PipeStreamV2Frame[],
  { lines, failure }: Lines,
): Reading {
  const steps: Translated[] = [];
  try {
    for (const [index, line] of lines.entries()) {
      const frame = frames[index];
      if (frame === undefined) {
        throw new Error(ONCE);
      }
      steps.push(stepOf(translator, frame, JSON.parse(line)));
    }
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return { steps, failure: error };
  }
  if (steps.length < frames.length) {
    return { steps, failure: failure ?? new Error(ONCE) };
  }
  return { steps };
}

function untranslated(frames: readonly PipeStreamV2Frame[]): Translated[] {
  return frames.map(() => ({ events: [] }));
}

/**
 * What a workflow's program made of the first frames given, at least one of them. Fewer than all when it failed or
 * said too much at the next: whoever asked commits these and asks again from there, if it still needs to. A program
 * that fails at the very first frame is asked a few times, since nothing here acts outside the run.
 */
async function translate(
  translator: WorkflowTranslator | undefined,
  batch: Batch,
  options: { readonly root: string; readonly deadline: number; readonly signal: AbortSignal },
): Promise<readonly Translated[]> {
  const artifact = translator?.artifact;
  if (translator === undefined || artifact === undefined || batch.frames.length === 0) {
    return untranslated(batch.frames);
  }
  const pinned = { translator, artifact };
  async function attempt(left: number): Promise<readonly Translated[]> {
    const deadline = Math.min(options.deadline, Date.now() + TIMEOUT_MS);
    const said = await hostLines(pinned.artifact, batch, { ...options, deadline, limit: ANSWER_LIMIT });
    const { steps, failure } = readingOf(pinned.translator, batch.frames, said);
    if (steps.length > 0) {
      return steps;
    }
    if (left <= 1 || Date.now() >= options.deadline) {
      throw failure ?? new Error(ONCE);
    }
    return await attempt(left - 1);
  }
  return await attempt(ATTEMPTS);
}

/** For a recorded journal, whole and from the beginning. */
function translateRecording(
  translator: WorkflowTranslator | undefined,
  frames: readonly PipeStreamV2Frame[],
): Reading {
  if (translator?.artifact === undefined) {
    return { steps: untranslated(frames) };
  }
  return readingOf(
    translator,
    frames,
    hostLinesOnce(translator.artifact, { state: null, frames }, TIMEOUT_MS),
  );
}

/** What a recording's frame gave. A failure counts from the frame it happened at, as it does while a run is live. */
function derivedAt({ steps, failure }: Reading, index: number): readonly Output[] {
  const step = steps[index];
  if (step === undefined) {
    throw failure ?? new Error(ONCE);
  }
  return step.events;
}

export type { Translated };
export { derivedAt, translate, translateRecording };
