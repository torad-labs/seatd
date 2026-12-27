import type { FakeProgram } from "./_agy-fake-program.ts";
import type { AgyWorld } from "./_agy-pipe-world.ts";

/* Models and processes in the single-owner scenarios. */

const CARBON = "gemini-4-carbon";
const NEON = "gemini-4-neon";
const COMMAND_STEP = 2;
const TASK = "task-2";
const LATER_STEP = 6;
const LATER_REPLY_STEP = 7;

function programAt(agy: AgyWorld, index: number): FakeProgram {
  const program = agy.programs[index];
  if (program === undefined) {
    throw new Error(`agy was not started ${index + 1} times`);
  }
  return program;
}

export { CARBON, COMMAND_STEP, LATER_REPLY_STEP, LATER_STEP, NEON, programAt, TASK };
