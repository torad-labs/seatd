import type { Heard, Scene } from "./_acp-launch-witness-scene.ts";

/*
 * A job that says each stop signal it is sent, and the proof of how many it was sent, by order and not by time.
 *
 * A job's trap runs when the command it found running ends, before the job's next round. So once the test has touched
 * the job's marker file (after the last point at which a signal could have been sent), the job says `probed` on its next
 * round, and every signal sent before the marker was touched has been said (`term`) before it. The test reads up to
 * `probed` and counts the `term` lines before it: a stray signal that the test's own order let in cannot be missed by
 * being slow, and none is waited for by the clock.
 */

const PROBED = "probed";
const TERM = "term";

/** Where a scene's job finds the marker the test touches. */
function probeOf(scene: Scene): string {
  return `${scene.witness.dir}/probe`;
}

/** The job's command: says `ready`, then each signal it is sent as `term`, and `probed` on each round once `probe` exists. */
function countingCommand(probe: string): string {
  return `trap 'echo ${TERM}' TERM; echo ready; while :; do sleep 0.05; if [ -e ${probe} ]; then echo ${PROBED}; fi; done`;
}

/** The `term` lines said before the first `probed` line. */
function signalsBefore(said: string): number {
  const lines = said.split("\n");
  return lines.slice(0, lines.indexOf(PROBED)).filter((line) => line === TERM).length;
}

/**
 * Touches the marker and reads what the job said up to its saying `probed`: how many stop signals it was sent before
 * the marker was touched.
 */
async function signalsHeard(said: Heard, probe: string): Promise<number> {
  await Bun.write(probe, "");
  return signalsBefore(await said.until(`${PROBED}\n`));
}

export { countingCommand, probeOf, signalsHeard };
