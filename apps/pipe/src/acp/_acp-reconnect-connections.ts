import { LAUNCHER } from "./_acp-carried-fixtures.ts";
import { layFakeAgy } from "./_acp-fake-agy-control.adapter.ts";
import { createAsyncQueue } from "./_acp-fake-queue.ts";
import { waitFor } from "./_acp-owned-processes.ts";
import type { AcpSessionDeps, AgyConnection, AgyNews } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { type ConnectionWitnesses, createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { hookEdgesOf } from "./acp-hook-edges.adapter.ts";
import { createGenerations, type LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The connections of the connection-replacement scene (`_acp-reconnect-scene.ts`): the real hook edges over the
 * stand-in `agy`, each connection's witness the real one, and the translator that resumes the scene's session after
 * the scene's own has let its folders go. What a connection's `agy` tells reaches the session with what the test has
 * it say, in the order it came.
 */

/** The session the scene's translator runs, and the launcher that started it, as a later translator names them. */
const SCENE_SESSION: FolderSession = {
  id: "0b6a2f4e-5d1c-4e7a-9a3b-7c2d1e0f9a8b",
  launcher: LAUNCHER,
};

/** A connection of the scene's, and the way a test has its `agy` say something. */
interface SceneConnection {
  readonly connection: AgyConnection;
  says(news: AgyNews): void;
  /** Whether the session has taken in all that was told so far. */
  isHeard(): boolean;
}

/** What the scene has started and must end: each `agy`'s connection, owned from the tick that made it. */
interface Ownership {
  isOver(): boolean;
  note(connection: SceneConnection): void;
}

/** The connection, whose news are the ones its `agy` tells and those a test has it say. */
function sayingConnection(real: AgyConnection): SceneConnection {
  const news = createAsyncQueue<AgyNews>();
  const connection: AgyConnection = {
    ...real,
    incoming: (): AsyncIterable<AgyNews> => {
      (async (): Promise<void> => {
        for await (const told of real.incoming()) {
          news.push(told);
        }
        news.end();
      })().catch((error: unknown) => {
        reportError(error);
      });
      return news.iterable;
    },
  };
  return { connection, says: news.push, isHeard: news.isRead };
}

/** The real hook edges over the stand-in `agy`, each connection's witness the real one and noted as it is made. */
async function connectionsOver(
  place: {
    readonly root: string;
    readonly env: Readonly<Record<string, string>>;
    /** The conversation its `agy` begins. */
    readonly conversation: string;
    /** The translator holds its folders by no lease, as on a host that has none to give. */
    readonly isUnleased?: boolean | undefined;
    /** The translator's witnesses, when it has them already: those of one that took an earlier one's folders over. */
    readonly witnesses?: ConnectionWitnesses | undefined;
  },
  ownership: Ownership,
): Promise<{
  /** The folder the session works in, where its `agy` is started. */
  readonly cwd: string;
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
  const cwd = `${root}/project`;
  const agy = await layFakeAgy(root, { conversation: place.conversation });
  const edges = await hookEdgesOf({
    bridge: parseAcpBridgeConfig([`--agy-bin=${agy}`], root),
    cwd,
    env,
    configDir: undefined,
    transcriptPathOf: (): undefined => undefined,
    log: (): void => undefined,
    resolve: (path: string): Promise<string | undefined> => Promise.resolve(path),
    witnesses,
    agy: createTranslatorAgyState(root),
    mcpFolder: `${root}/mcp`,
  });
  const startAgy: AcpSessionDeps["startAgy"] = (...args) => {
    if (ownership.isOver()) {
      return { connection: undefined, reason: "the scene is over" };
    }
    const { connection } = edges.startAgy(...args);
    if (connection === undefined) {
      throw new Error("a connection of the scene has no folder");
    }
    const saying = sayingConnection(connection);
    ownership.note(saying);
    return { connection: saying.connection, reason: "" };
  };
  return { cwd, startAgy, made, witnesses };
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

export type { SceneConnection };
export { connectionsOver, resumedOver, SCENE_SESSION };
