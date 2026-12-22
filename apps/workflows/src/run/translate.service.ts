import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { Json, Output, WorkflowTranslator } from "@seatd/workflow/plan";
import { validOutput } from "@seatd/workflow/verify";
import { host, hostOnce } from "./artifact.adapter.ts";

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

function stepsOf(translator: WorkflowTranslator, batch: Batch, answer: unknown): Translated[] {
  if (!Array.isArray(answer) || answer.length !== batch.frames.length) {
    throw new Error("the workflow translator must answer once for each frame");
  }
  return batch.frames.map((frame, index) => {
    const step: unknown = answer[index];
    if (step === null || typeof step !== "object" || !("facts" in step)) {
      throw new Error("invalid workflow translator answer");
    }
    const events = eventsOf(translator, frame, step.facts);
    if (!("state" in step)) {
      return { events };
    }
    const { state } = step;
    if (!isJson(state) || JSON.stringify(state).length > STATE_LIMIT) {
      throw new Error("the workflow translator's state must be JSON of at most 64 KiB");
    }
    return { state, events };
  });
}

/** Nothing here acts outside the run, so a program that crashed or hung is simply asked again, a few times. */
async function translate(
  translator: WorkflowTranslator | undefined,
  batch: Batch,
  options: { readonly root: string; readonly deadline: number; readonly signal: AbortSignal },
): Promise<Translated[]> {
  const artifact = translator?.artifact;
  if (translator === undefined || artifact === undefined || batch.frames.length === 0) {
    return batch.frames.map(() => ({ events: [] }));
  }
  async function attempt(left: number): Promise<unknown> {
    try {
      const deadline = Math.min(options.deadline, Date.now() + TIMEOUT_MS);
      return await host(artifact ?? { code: "", sha256: "" }, batch, {
        ...options,
        deadline,
        limit: ANSWER_LIMIT,
      });
    } catch (error) {
      if (left <= 1 || options.signal.aborted || Date.now() >= options.deadline) {
        throw error;
      }
      return await attempt(left - 1);
    }
  }
  return stepsOf(translator, batch, await attempt(ATTEMPTS));
}

/** For a recorded journal, whole and from the beginning. */
function translateRecording(
  translator: WorkflowTranslator | undefined,
  frames: readonly PipeStreamV2Frame[],
): Translated[] {
  if (translator?.artifact === undefined) {
    return frames.map(() => ({ events: [] }));
  }
  const batch = { state: null, frames };
  return stepsOf(translator, batch, hostOnce(translator.artifact, batch, TIMEOUT_MS));
}

export type { Translated };
export { translate, translateRecording };
