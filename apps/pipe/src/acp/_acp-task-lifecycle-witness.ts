import { announceLaunchSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { createLaunchWitnessDirSync } from "../adapters/host-files/launch-witness-folder.adapter.ts";
import { hostProcesses } from "../composition/platform.ts";
import { here } from "./_acp-launch-stops-scene.ts";
import { own, ownFolder } from "./_acp-owned-processes.ts";
import { witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { CommandStopTarget } from "./acp-session-deps.types.ts";
import type { LaunchBindings } from "./acp-task-lifecycle.types.ts";

/*
 * The launch witness of the drawer scene (`_acp-task-lifecycle-scene.ts`): a real witness folder of the scene's own.
 * A launch is recorded in it by the writer the hook itself records one with, and the drawer reads it through the
 * bindings a connection is given. Nothing stands in for either: a name two launches were announced under reads as
 * ambiguous because the folder says so. A launch is watched by the connection's own watch over that folder
 * (`witnessLaunchesOf`) and the host's process reads, with nothing in its place. The folder and the watch are the test
 * file's to end (`endOwned`).
 */

/** A launch as the hook is asked about it: the names `agy` gave it, the call's id first, and the step it is of. */
interface AnnouncedLaunch {
  readonly names: readonly string[];
  readonly step: number;
}

interface SceneWitness {
  /** What the connection's drawer reads the folder through. */
  readonly bindings: LaunchBindings;
  /** Records a launch as the hook does, and says the token it was given. */
  announce(launch: AnnouncedLaunch): string;
  /** The token of the launch announced at `step`. */
  tokenAt(step: number): string;
  /** The connection's real watch of a launch: nothing for a launch no shell recorded itself under. */
  watch(target: CommandStopTarget): Promise<boolean> | undefined;
}

function sceneWitness(conversationId: string, log: (line: string) => void): SceneWitness {
  const root = `/tmp/acpl.${crypto.randomUUID()}`;
  ownFolder(root);
  const dir = createLaunchWitnessDirSync(root, "witness", { hooksJson: "{}", shims: [] });
  const tokens = new Map<number, string>();
  const launches = witnessLaunchesOf({
    witnessDir: dir,
    facts: hostProcesses,
    origin: here(),
    host: here(),
    log,
  });
  own(() => launches.close());
  return {
    bindings: launchBindingsOf({ dir }, log),
    watch: (target: CommandStopTarget): Promise<boolean> | undefined => launches.watchCommand?.(target),
    announce: (launch: AnnouncedLaunch): string => {
      const [callId] = launch.names;
      if (callId === undefined) {
        throw new Error("a launch is announced under its call's id at least");
      }
      const token = announceLaunchSync(dir, { conversationId, callId, names: launch.names, command: "" });
      tokens.set(launch.step, token);
      return token;
    },
    tokenAt: (step: number): string => {
      const token = tokens.get(step);
      if (token === undefined) {
        throw new Error(`no launch was announced at step ${step}`);
      }
      return token;
    },
  };
}

/** A scene of a connection that may have a witness. */
interface Witnessed {
  readonly witness: SceneWitness | undefined;
}

/** The scene's witness, which a test of a connection that has none does not ask for. */
function witnessOf(scene: Witnessed): SceneWitness {
  if (scene.witness === undefined) {
    throw new Error("the scene's connection has no launch witness");
  }
  return scene.witness;
}

/** The token the hook gave the launch of the command begun at `step`. */
function launchToken(scene: Witnessed, step: number): string {
  return witnessOf(scene).tokenAt(step);
}

/** The hook records a launch under each name `agy` gave it: a name a second launch claims names neither. */
function announce(scene: Witnessed, launch: AnnouncedLaunch): void {
  witnessOf(scene).announce(launch);
}

/** What the witness's folder says of a name `agy` gave: its one launch's token, or that more than one claims it. */
function tokenOf(scene: Witnessed, name: string): string | "ambiguous" | undefined {
  return witnessOf(scene).bindings.tokenOf?.(name);
}

export type { SceneWitness };
export { announce, launchToken, sceneWitness, tokenOf };
