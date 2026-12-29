import type { Heard, Scene } from "./_acp-launch-witness-scene.ts";

/*
 * A job that says each stop signal it is sent, and the proof of how many it was sent, by the job's own order and rounds,
 * not by a clock.
 *
 * A job's trap runs when the command it found running ends, before the job's next round. So once the test has touched
 * the job's marker file (after the last stop it asked), the job says `probed` on each round, and every signal sent
 * before the marker was touched has been said (`term`) before its first `probed`, whatever ticks the job had printed
 * and the pipe still held. A signal a stop left on a timer, and that is sent after the marker, is caught by the job's
 * own rounds: the test reads until the job has said `probed` on `ROUNDS` rounds, which is the job going round its loop
 * that many times after the marker, each round at least its own `sleep` long, and longer the more loaded the machine.
 * No wait of the test's is a number of milliseconds.
 */

const PROBED = "probed";
const TERM = "term";
/** The rounds of the job's loop the test reads after the marker: at least the 300 ms a fixed settle gave. */
const ROUNDS = 7;

/** Where a scene's job finds the marker the test touches. */
function probeOf(scene: Scene): string {
  return `${scene.witness.dir}/probe`;
}

/** The job's command: says `ready`, then each signal it is sent as `term`, and `probed` on each round once `probe` exists. */
function countingCommand(probe: string): string {
  return `trap 'echo ${TERM}' TERM; echo ready; while :; do sleep 0.05; if [ -e ${probe} ]; then echo ${PROBED}; fi; done`;
}

/** How many of the lines a job said are `line`. */
function linesOf(said: string, line: string): number {
  return said.split("\n").filter((each) => each === line).length;
}

/**
 * Touches the marker and reads what the job said until it has answered it on `ROUNDS` rounds: how many stop signals it
 * said, which is every one sent before the marker was touched and every one sent within those rounds.
 */
async function signalsHeard(said: Heard, probe: string): Promise<number> {
  await Bun.write(probe, "");
  const text = await said.until((spoken: string): boolean => linesOf(spoken, PROBED) >= ROUNDS);
  return linesOf(text, TERM);
}

export { countingCommand, linesOf, probeOf, signalsHeard };
