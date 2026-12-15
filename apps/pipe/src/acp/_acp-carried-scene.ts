import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostBootId, hostPidDomain, hostProcesses } from "../composition/platform.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  type Launched,
  recorded,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { type End, endEach, own, ownChild, ownFolder } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import { type ConnectionWitnesses, createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";
import { createGenerations, type LaunchWitness, recordedLaunchOf } from "./acp-launch-witness.adapter.ts";

/*
 * The world of the carried-launch tests: one runtime folder of the test's own, and in it as many translators as the
 * test makes, each with a random name of its own as two processes of `seatd-pipe --acp` have. Their witnesses, hooks,
 * shims, records and the host's process reads are the real ones, and so are the commands: shells the test starts as
 * `agy` starts them, ended when the world closes or by the file's `afterAll` (`_acp-owned-processes.ts`).
 */

const PATH_VARIABLE = "PATH";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
/** Says it runs, and runs until it is ended. */
const SERVE = "echo ready; exec sleep 600";
const STAND_IN_ARGV: readonly string[] = ["sleep", "600"];

/** One life of one pid, as a folder's holder record names a translator. */
interface Self {
  readonly pid: number;
  readonly start: string;
}

interface TranslatorOptions {
  readonly session?: FolderSession;
  /** The process the translator is; the test's own unless given, which runs for as long as the test does. */
  readonly self?: Self;
  readonly host?: { readonly pidDomain: string | undefined; readonly bootId: string | undefined };
}

interface Translator {
  readonly witnesses: ConnectionWitnesses;
  /** What it logged. */
  readonly lines: readonly string[];
  /** A connection's witness, as the translator makes one for each `agy` it starts. */
  connect(): LaunchWitness;
}

/** A command the test runs under a witness, and the row Desktop is shown for it. */
interface Served {
  readonly callId: string;
  readonly rowId: string;
  readonly command?: string;
}

interface CarriedWorld {
  /** The runtime folder every translator of the world makes its folders in. */
  readonly root: string;
  translator(options?: TranslatorOptions): Translator;
  /** Runs the call as `agy` does (the hook, then the shell through its shim), and records its row with the witness. */
  serve(witness: LaunchWitness, served: Served): Promise<Launched>;
  /** A process of the test's own that stands as a translator's: its identity, and its end, seen. */
  standIn(): { readonly self: Self; end(): Promise<void> };
}

function identityOf(pid: number): Self {
  const read = hostProcesses()?.identity(pid);
  if (read?.kind !== "known") {
    throw new Error(`the host would not say which life of ${pid} this is`);
  }
  return { pid, start: read.value.start };
}

function translatorIn(root: string, ends: End[], options: TranslatorOptions): Translator {
  const lines: string[] = [];
  const witnesses = createConnectionWitnesses({
    env: runtimeEnvOf(root),
    isScheduleDenied: false,
    session: options.session,
    generations: createGenerations(),
    facts: hostProcesses,
    host: options.host ?? { pidDomain: hostPidDomain(), bootId: hostBootId() },
    self: options.self,
    log: (line: string): void => {
      lines.push(line);
    },
  });
  ends.push(own(() => witnesses.closeAll()));
  return {
    witnesses,
    lines,
    connect: (): LaunchWitness => {
      const witness = witnesses.start();
      if (witness === undefined) {
        throw new Error("no launch witness could be made");
      }
      return witness;
    },
  };
}

async function serve(ends: End[], witness: LaunchWitness, served: Served): Promise<Launched> {
  const command = served.command ?? SERVE;
  const line = await announcedCommand(witness, commandCall(served.callId, command));
  const child = Bun.spawn(["bash", "-c", line], {
    env: {
      ...Bun.env,
      [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
      [CONVERSATION_VARIABLE]: CONVERSATION,
    },
    detached: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  ends.push(ownChild(child));
  await waitReady(child);
  await recorded(witness, served.callId);
  witness.noteRow?.({
    rowId: served.rowId,
    toolUseId: served.callId,
    launchName: served.callId,
    taskType: "local_bash",
    isBackgrounded: true,
    description: command,
  });
  return child;
}

/** Runs `body` in a world of its own, and ends everything the world started. */
async function inCarriedWorld(body: (world: CarriedWorld) => Promise<void>): Promise<void> {
  const root = `/tmp/acpc.${crypto.randomUUID()}`;
  // Ended last: the folder goes after every translator and process of the world.
  const ends: End[] = [ownFolder(root)];
  try {
    await body({
      root,
      translator: (options: TranslatorOptions = {}): Translator => translatorIn(root, ends, options),
      serve: (witness: LaunchWitness, served: Served): Promise<Launched> => serve(ends, witness, served),
      standIn: (): { readonly self: Self; end(): Promise<void> } => {
        const child = Bun.spawn([...STAND_IN_ARGV], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        ends.push(ownChild(child));
        return {
          self: identityOf(child.pid),
          end: async (): Promise<void> => {
            child.kill("SIGKILL");
            await child.exited;
          },
        };
      },
    });
  } finally {
    endEach(ends);
  }
}

/** The file a witness's shim recorded a call's launch in, and the start it recorded. */
function launchFileOf(
  witness: LaunchWitness,
  callId: string,
): { readonly path: string; readonly start: string } {
  const record = readLaunchRecordSync(witness.dir, callId);
  const launch = recordedLaunchOf(witness.dir, callId)?.identity;
  if (record === undefined || record === "ambiguous" || launch?.kind !== "one") {
    throw new Error(`no one launch is recorded for ${callId}`);
  }
  if (launchIdentityOf(record.arrivals).kind !== "one") {
    throw new Error(`the launch recorded for ${callId} names no one shell`);
  }
  return { path: `${witness.dir}/launches/${record.token}`, start: launch.start };
}

/** Every file and folder under `dir`, by its path from there, sorted. */
async function namesUnder(dir: string): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob("**").scan({ cwd: dir, dot: true, onlyFiles: false }));
  return names.toSorted();
}

export type { CarriedWorld, Self, Translator };
export { inCarriedWorld, launchFileOf, namesUnder, SERVE };
