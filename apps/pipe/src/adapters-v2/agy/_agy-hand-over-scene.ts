import type { FakeProgram } from "./_agy-fake-program.ts";
import { leftRunning, over, settled } from "./_agy-pipe-records.ts";
import type { AgyWorld } from "./_agy-pipe-world.ts";

/* A conversation handed from one `agy` to another while work runs in the background, for the tests of it. */

const CARBON = "gemini-4-carbon";
const NEON = "gemini-4-neon";
const COMMAND_STEP = 2;
const TASK = "task-2";
const LATER_STEP = 6;
const LATER_REPLY_STEP = 7;
const LATER_TASK = "task-6";

function programAt(agy: AgyWorld, index: number): FakeProgram {
  const program = agy.programs[index];
  if (program === undefined) {
    throw new Error(`agy was not started ${index + 1} times`);
  }
  return program;
}

/** The process at `index` writes a line, whichever is the newest. */
async function sayFrom(agy: AgyWorld, index: number, record: ReturnType<typeof over>): Promise<void> {
  programAt(agy, index).write(record);
  await agy.pipe.chain;
  await settled();
}

/** The process at `index` says that the command of `step` ended, and its word is in the conversation's folder. */
async function ends(agy: AgyWorld, index: number, step: number, task: string): Promise<void> {
  await sayFrom(agy, index, over(step));
  agy.words = [...agy.words, { id: `word of ${task}`, sender: task, content: "It finished." }];
}

/** Long enough for a parked process with nothing left to run to be ended. */
const QUIET = 12;

/** A command left running, and another model chosen: the conversation is with a second `agy`, given `text`. */
async function handedOver(text: string): Promise<AgyWorld> {
  const { agy } = await leftRunning();
  agy.pipe.configure({ model: CARBON });
  agy.give(text);
  await settled();
  return agy;
}

export {
  CARBON,
  COMMAND_STEP,
  ends,
  handedOver,
  LATER_REPLY_STEP,
  LATER_STEP,
  LATER_TASK,
  NEON,
  programAt,
  QUIET,
  sayFrom,
  TASK,
};
