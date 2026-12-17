import { hostFolderLease } from "../composition/platform.ts";
import type { createLineStream } from "./_acp-fake.ts";
import { type End, endEach, own, ownFolder } from "./_acp-owned-processes.ts";
import {
  ACK_ID,
  ACK_METHOD,
  argvOf,
  CRASH_METHOD,
  realLauncher,
  SAY_METHOD,
  type StartKind,
  TURN_OVER_METHOD,
  writeAgent,
} from "./_acp-ownership-agent.ts";
import { type Desk, deskOver, type StageTranslator } from "./_acp-ownership-desk.ts";
import type { LauncherHost } from "./_acp-ownership-launcher.ts";
import { type WatchedLease, watchedLease } from "./_acp-ownership-leases.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { AcpConnection, JsonRecord } from "./acp.types.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { provenanceOf } from "./acp-carried-launches.policy.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";
import { createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { createGenerations } from "./acp-launch-witness.adapter.ts";
import { type LauncherIdentity, launcherLifeOf } from "./acp-launcher-identity.policy.ts";
import { readLauncherIdentity } from "./acp-process-witnesses.adapter.ts";

/*
 * The stage of the ownership oracle (`acp-ownership-model.service.integration.test.ts`,
 * `acp-ownership-named.service.integration.test.ts`): real sessions over real translators in one runtime folder, each
 * translator started from an argument list read by the readers a real one uses, under a launcher that is a real
 * process the host answers for (`_acp-ownership-agent.ts`). A later translator starts once the earlier ones have let
 * their folders go, as a launcher that restarts does, and takes over what its own start entitles it to: it asks
 * until no lease just given back was refused to it (`_acp-ownership-leases.ts`), and then goes on with what it holds,
 * so a start that is rightly given nothing does not strand the test. No wait of the stage counts time.
 */

/** How long between two looks at what the stage waits for. No wait of the stage counts them. */
const POLL_MS = 2;

interface Stage {
  readonly root: string;
  readonly launcher: LauncherIdentity;
  /** The ends of the commands a test started on the stage; the stage runs them when it closes. */
  readonly started: End[];
  isOver(): boolean;
  /** The arguments a launcher gives a translator it starts as `kind`: `session` its own, `earlier` the one before. */
  argvOf(kind: StartKind, ids: { readonly session: string; readonly earlier: string }): readonly string[];
  /** Every translator made so far lets its folders go, and one is started from `argv`. It has taken nothing over. */
  startedFrom(argv: readonly string[]): StageTranslator;
  /**
   * The translator asks for what its start entitles it to, and again for as long as a lease just given back was
   * refused to it (`_acp-ownership-leases.ts`): it has then looked at every folder there is to take.
   */
  takenOver(translator: StageTranslator): Promise<void>;
  /** The translator's session, and Desktop's side of it. */
  deskOn(translator: StageTranslator): Promise<Desk>;
  /** Every translator made so far lets its folders go, as a process that exits does. */
  letGo(): void;
  /** Waits until the folders let go can be taken by a translator that is a process of its own. */
  freed(): Promise<void>;
  /**
   * Sets a gate on a folder's lease (`_acp-ownership-leases.ts`): its change runs at the `nth` take of it from now,
   * after what the taker read with the lease in hand and before it acts on that. What comes back withdraws a gate
   * no take has come to; nothing comes back where the host has no lease.
   */
  gate(dir: string, at: { readonly nth: number; change(): void }): (() => void) | undefined;
  /**
   * The agent most recently started says `update`, a line of its own with no request to answer. What comes back
   * tells whether the translator has taken the line in: it has answered what the agent asked right after it.
   */
  agentSays(update: JsonRecord): Promise<() => Promise<boolean>>;
  /** The agent most recently started ends the turn it holds open by itself, over whatever call is still open. */
  endTurn(): void;
  /** How many prompts the stage's agents have taken. */
  prompts(): Promise<number>;
  /** The processes the stage's agents said they are, in the order they started. */
  agentPids(): Promise<readonly number[]>;
  /** The agent most recently started dies, as `agy` does when it crashes. */
  crashAgent(): void;
  /** How many agents the stage's sessions have started. */
  agents(): number;
  /** What the host answers for the launcher, on a stage whose sessions watch it; none on one whose do not. */
  launcherHost(): LauncherHost | undefined;
}

/** What the stage has made and must end. */
interface Made {
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  readonly inputs: ReturnType<typeof createLineStream>[];
  readonly sessions: Promise<unknown>[];
  readonly connections: AcpConnection[];
  readonly translators: StageTranslator[];
  /** The pid space and the boot the stage's translators read; the host's own unless a test says. */
  readonly origin: FolderOrigin | undefined;
  /** The host's folder lease, watched; none on a platform that has none. */
  readonly leases: WatchedLease | undefined;
  /** What the host answers for the launcher, where the stage's sessions watch it. */
  host: LauncherHost | undefined;
  readonly watches: (() => void)[];
  ids: number;
  said: number;
  isOver: boolean;
}

function translatorFrom(made: Made, argv: readonly string[]): StageTranslator {
  const said = parseAcpBridgeConfig(argv);
  const { resume, sessionId } = parseClaudeArgs(said.restArgv);
  let life: Parameters<typeof provenanceOf>[0]["life"];
  if (said.launcher !== undefined) {
    life = launcherLifeOf(said.launcher, readLauncherIdentity(said.launcher.pid));
  }
  const { session, asked } = provenanceOf({ resume, sessionId, argv: said.restArgv, said, life });
  const lines: string[] = [];
  let lease: { readonly lease?: WatchedLease["lease"] } = {};
  if (made.leases !== undefined) {
    lease = { lease: made.leases.lease };
  }
  const witnesses = createConnectionWitnesses({
    env: made.env,
    isScheduleDenied: false,
    session,
    generations: createGenerations(),
    host: made.origin,
    ...lease,
    log: (line: string): void => {
      lines.push(line);
    },
  });
  return { witnesses, session, asked, lines };
}

/** How many prompts the agents of the stage at `root` have noted. */
async function promptsTaken(root: string): Promise<number> {
  const taken = Bun.file(`${root}/prompts`);
  if (await taken.exists()) {
    return taken.size;
  }
  return 0;
}

/** The processes the agents of the stage at `root` said they are. */
async function agentsSaid(root: string): Promise<readonly number[]> {
  const said = Bun.file(`${root}/agents`);
  if (!(await said.exists())) {
    return [];
  }
  return (await said.text())
    .split("\n")
    .filter((line) => line.length > 0)
    .map(Number);
}

/** The agent of `connection` says `update` and then asks what the translator refuses; whether that was refused yet. */
async function saidBy(
  made: Made,
  connection: AcpConnection,
  update: JsonRecord,
): Promise<() => Promise<boolean>> {
  made.said += 1;
  const { said } = made;
  const asked = JSON.stringify({ jsonrpc: "2.0", id: `${ACK_ID}${said}`, method: ACK_METHOD });
  await Bun.write(`${made.root}/say.${said}`, `${JSON.stringify(update)}\n${asked}\n`);
  connection.notify(SAY_METHOD, { say: said });
  return (): Promise<boolean> => Bun.file(`${made.root}/ack.${said}`).exists();
}

function stageOver(made: Made, launcher: LauncherIdentity, started: End[]): Stage {
  const letGo = (): void => {
    for (const translator of made.translators) {
      translator.witnesses.closeAll();
    }
  };
  const newest = (): AcpConnection => {
    const connection = made.connections.at(-1);
    if (connection === undefined) {
      throw new Error("no agent was started");
    }
    return connection;
  };
  return {
    root: made.root,
    launcher,
    started,
    letGo,
    isOver: (): boolean => made.isOver,
    freed: async (): Promise<void> => {
      await made.leases?.freed(() => made.isOver);
    },
    gate: (dir: string, at: { readonly nth: number; change(): void }): (() => void) | undefined =>
      made.leases?.gate(dir, at),
    agents: (): number => made.connections.length,
    launcherHost: (): LauncherHost | undefined => made.host,
    argvOf: (kind: StartKind, ids: { readonly session: string; readonly earlier: string }) =>
      argvOf(launcher, { kind, ...ids }),
    startedFrom: (argv: readonly string[]): StageTranslator => {
      letGo();
      const translator = translatorFrom(made, argv);
      made.translators.push(translator);
      return translator;
    },
    takenOver: async (translator: StageTranslator): Promise<void> => {
      for (;;) {
        made.leases?.mark();
        const taking = translator.witnesses.takeOver(translator.asked);
        await taking.taken;
        await taking.swept;
        if (made.leases?.lagged() !== true || made.isOver) {
          return;
        }
        await Bun.sleep(POLL_MS);
      }
    },
    deskOn: (translator: StageTranslator): Promise<Desk> => deskOver(made, translator),
    agentSays: (update: JsonRecord): Promise<() => Promise<boolean>> => saidBy(made, newest(), update),
    endTurn: (): void => {
      newest().notify(TURN_OVER_METHOD, {});
    },
    prompts: (): Promise<number> => promptsTaken(made.root),
    agentPids: (): Promise<readonly number[]> => agentsSaid(made.root),
    crashAgent: (): void => {
      newest().post(CRASH_METHOD, {});
    },
  };
}

function watchedHostLease(): WatchedLease | undefined {
  const lease = hostFolderLease();
  if (lease === undefined) {
    return undefined;
  }
  return watchedLease(lease);
}

/**
 * Runs `body` on a stage. Its folder, translators, sessions and processes are registered before any is made, in the
 * order they must end (`_acp-owned-processes.ts`), so a body the runner timed out leaves nothing behind.
 */
async function onStage(
  body: (stage: Stage) => Promise<void>,
  origin?: FolderOrigin | undefined,
  isLauncherWatched = false,
): Promise<void> {
  const root = `/tmp/acpo.${crypto.randomUUID()}`;
  const made: Made = {
    root,
    env: runtimeEnvOf(root),
    inputs: [],
    sessions: [],
    connections: [],
    translators: [],
    origin,
    leases: watchedHostLease(),
    host: undefined,
    watches: [],
    ids: 0,
    said: 0,
    isOver: false,
  };
  const endFolder = ownFolder(root);
  const started: End[] = [];
  const endStarted = own(() => endEach(started));
  const endWitnesses = own(() => {
    for (const translator of made.translators) {
      translator.witnesses.closeAll();
    }
  });
  const endProcesses = own(() => {
    made.isOver = true;
    for (const stop of made.watches) {
      stop();
    }
    // A turn left open ends with its agent, which ends the session's wait on it.
    for (const connection of made.connections) {
      connection.close();
    }
    for (const input of made.inputs) {
      input.end();
    }
  });
  try {
    await writeAgent(root);
    const launcher = realLauncher(started);
    if (isLauncherWatched) {
      made.host = { launcher, unanswered: 0, isReplaced: false, reads: 0 };
    }
    await body(stageOver(made, launcher, started));
  } finally {
    endProcesses();
    await Promise.all(made.sessions);
    endWitnesses();
    endStarted();
    endFolder();
  }
}

export type { Stage };
export { onStage };
