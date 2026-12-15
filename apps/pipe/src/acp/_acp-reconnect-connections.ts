import { LAUNCHER } from "./_acp-carried-fixtures.ts";
import { waitFor } from "./_acp-owned-processes.ts";
import type { AcpConnection, AcpSessionDeps } from "./acp.types.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { type ConnectionWitnesses, createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { hookEdgesOf } from "./acp-hook-edges.adapter.ts";
import { createGenerations, type LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The connections of the connection-replacement scene (`_acp-reconnect-scene.ts`): the real hook edges over the
 * scripted agent, each connection's witness the real one, and the translator that resumes the scene's session after
 * the scene's own has let its folders go.
 */

/** The session the scene's translator runs, and the launcher that started it, as a later translator names them. */
const SCENE_SESSION: FolderSession = {
  id: "0b6a2f4e-5d1c-4e7a-9a3b-7c2d1e0f9a8b",
  launcher: LAUNCHER,
};

/** What the scene has started and must end: each agent's connection, owned from the tick that made it. */
interface Ownership {
  isOver(): boolean;
  note(connection: AcpConnection): void;
}

/** The real hook edges over the scripted agent, each connection's witness the real one and noted as it is made. */
async function connectionsOver(
  place: {
    readonly root: string;
    readonly env: Readonly<Record<string, string>>;
    /** The translator holds its folders by no lease, as on a host that has none to give. */
    readonly isUnleased?: boolean | undefined;
    /** The translator witnesses no launch (`--acp-launch-witness=off`): no connection of its has a witness. */
    readonly isOff?: boolean | undefined;
    /** The translator's witnesses, when it has them already: those of one that took an earlier one's folders over. */
    readonly witnesses?: ConnectionWitnesses | undefined;
  },
  ownership: Ownership,
): Promise<{
  readonly startAgy: AcpSessionDeps["startAgy"];
  readonly made: LaunchWitness[];
  readonly witnesses: ConnectionWitnesses;
}> {
  const { root, env } = place;
  let options: Parameters<typeof createConnectionWitnesses>[0] = {
    env,
    isScheduleDenied: false,
    session: SCENE_SESSION,
    log: (): void => undefined,
  };
  if (place.isUnleased === true) {
    options = { ...options, lease: undefined };
  }
  if (place.isOff === true) {
    options = { ...options, isOff: true };
  }
  const real = place.witnesses ?? createConnectionWitnesses(options);
  const made: LaunchWitness[] = [];
  const witnesses: ConnectionWitnesses = {
    ...real,
    start: (childEnv?: Readonly<Record<string, string | undefined>>): LaunchWitness | undefined => {
      const witness = real.start(childEnv);
      if (witness !== undefined) {
        made.push(witness);
      }
      return witness;
    },
  };
  const bridge = {
    ...parseAcpBridgeConfig(["--acp-bin", `${root}/agent`, "--acp-add-dir-flag=--add-dir"], root),
    hasLaunchWitness: true,
  };
  const edges = await hookEdgesOf({
    bridge,
    cwd: `${root}/project`,
    env,
    configDir: undefined,
    transcriptPathOf: (): undefined => undefined,
    log: (): void => undefined,
    resolve: (path: string): Promise<string | undefined> => Promise.resolve(path),
    witnesses,
  });
  const startAgy: AcpSessionDeps["startAgy"] = (...args: Parameters<AcpSessionDeps["startAgy"]>) => {
    if (ownership.isOver()) {
      return Promise.resolve({ connection: undefined, reason: "the scene is over" });
    }
    // The agent is spawned inside this call, and `then` of a settled promise runs in the next microtask, before the
    // runner can run a timer: no timeout falls between the process existing and the scene owning it.
    return edges.startAgy(...args).then((result) => {
      if (result.connection !== undefined) {
        ownership.note(result.connection);
      }
      return result;
    });
  };
  return { startAgy, made, witnesses };
}

/**
 * A later translator of the scene's session, as a resumed launcher starts one: the earlier one lets go of every
 * folder it held, as a process that exits does, and the later one takes them over. A lease just given back may be
 * refused for a moment, so it asks until it holds a row.
 */
async function resumedOver(
  env: Readonly<Record<string, string>>,
  earlier: ConnectionWitnesses,
): Promise<ConnectionWitnesses> {
  earlier.closeAll();
  const later = createConnectionWitnesses({
    env,
    isScheduleDenied: false,
    session: SCENE_SESSION,
    generations: createGenerations(),
    log: (): void => undefined,
  });
  await waitFor(
    async (): Promise<boolean> => {
      await later.takeOver({
        resumeId: SCENE_SESSION.id,
        succeeds: undefined,
        launcher: SCENE_SESSION.launcher,
      }).taken;
      return later.carried.rows().length > 0;
    },
    "the earlier translator's rows taken over",
    (): boolean => false,
  );
  return later;
}

export { connectionsOver, resumedOver, SCENE_SESSION };
