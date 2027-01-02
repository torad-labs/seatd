import { hostProcesses } from "../composition/platform.ts";
import { countingCommand, probeOf } from "./_acp-counting-job.ts";
import { stopsUnder, tokenNamed } from "./_acp-launch-stops-scene.ts";
import { heard, type Launched, launchCall, type Scene } from "./_acp-launch-witness-scene.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";

/*
 * A launched job that says each stop signal it is sent (`_acp-counting-job.ts`), bound to its call, with the stops of
 * as many connections of its folder as a test asks for: each remembers nothing of another.
 */

/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;

interface Stopping {
  readonly child: Launched;
  readonly said: ReturnType<typeof heard>;
  /** The marker the job answers (`_acp-counting-job.ts`). */
  readonly probe: string;
  readonly token: string;
  /** Another connection, or another translator, that holds the same folder: it remembers nothing of the first. */
  stops(log?: string[]): WitnessLaunches;
}

async function counting(scene: Scene, callId: string): Promise<Stopping> {
  const probe = probeOf(scene);
  const child = await launchCall(scene, { callId, command: countingCommand(probe) });
  const said = heard(child);
  await said.until("ready");
  const stops = (log: string[] = []): WitnessLaunches =>
    stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      observeMs: AT_ONCE_MS,
      log: (line: string): void => {
        log.push(line);
      },
    });
  const token = tokenNamed(stops(), callId);
  if (token === undefined || token === "ambiguous") {
    throw new Error(`no one launch is bound to ${callId}`);
  }
  return { child, said, probe, token, stops };
}

export { counting, type Stopping };
