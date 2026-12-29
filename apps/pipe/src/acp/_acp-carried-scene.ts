import type { PathLease } from "@seatd/host/path-lease.port";
import { recoveryRootOf } from "../adapters/host-files/launch-carry-files.adapter.ts";
import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { hostBootId, hostFolderLease, hostPidDomain } from "../composition/platform.ts";
import { type TranslatorProcess, translatorProcessIn } from "./_acp-carried-process-scene.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  type Launched,
  recorded,
  waitReady,
} from "./_acp-launch-witness-scene.ts";
import { startShell } from "./_acp-owned-groups.ts";
import { type End, endEach, own, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { runtimeEnvOf } from "./_acp-reconnect-scene.ts";
import type { SweepBounds } from "./acp-carried-folders.adapter.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderSession, ownerOf } from "./acp-carried-records.policy.ts";
import { type ConnectionWitnesses, createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { parseJsonRecordLine, stringField } from "./acp-json.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import { type ArrivalForm, launchIdentityOf } from "./acp-launch-identity.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The world of the carried-launch tests: one runtime folder of the test's own, and in it as many translators as the
 * test makes, each with a random name of its own as two processes of `seatd-pipe --agy` have. Their witnesses, hooks,
 * shims, records, leases and the host's process reads are the real ones, and so are the commands: shells the test
 * starts as `agy` starts them, ended when the world closes or by the file's `afterAll` (`_acp-owned-processes.ts`).
 *
 * A translator is made in the test's own process (`translator`) or as a process of its own (`process`,
 * `_acp-carried-translator-child.ts`), which can be killed outright or stopped where it is, as a real one can.
 *
 * A lease one process gave back can be refused for a moment to the next that asks: a child the first started holds
 * a copy of its descriptors from its fork until its exec. So a test waits for a take-over it expects (`taken`), and
 * never counts on its happening at the first ask.
 */

const PATH_VARIABLE = "PATH";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";
/** Says it runs, and runs until it is ended. */
const SERVE = "echo ready; exec sleep 600";

interface TranslatorOptions {
  readonly session?: FolderSession;
  readonly host?: { readonly pidDomain: string | undefined; readonly bootId: string | undefined };
  /** What the translator holds its folders by: the host's own lease unless given, and none when given as none. */
  readonly lease?: PathLease | undefined;
  /** What one start's sweep is bounded by: the build's own bounds unless given. */
  readonly sweep?: SweepBounds;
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
  /** False for a row recorded before its invocation was bound to any launch. */
  readonly isBound?: boolean;
}

interface CarriedWorld {
  /** The runtime folder every translator of the world is given. */
  readonly root: string;
  /** Where the world's translators make their folders: this user's own root under the runtime folder. */
  readonly folders: string;
  translator(options?: TranslatorOptions): Translator;
  /** A translator of `session` in a process of its own. */
  process(session: FolderSession): Promise<TranslatorProcess>;
  /** Runs the call as `agy` does (the hook, then the shell through its shim), and records its row with the witness. */
  serve(witness: LaunchWitness, served: Served): Promise<Launched>;
}

function translatorIn(root: string, ends: End[], options: TranslatorOptions): Translator {
  const lines: string[] = [];
  let lease: { readonly lease?: PathLease | undefined } = {};
  if ("lease" in options) {
    lease = { lease: options.lease };
  }
  const witnesses = createConnectionWitnesses({
    env: runtimeEnvOf(root),
    isScheduleDenied: false,
    session: options.session,
    host: options.host ?? { pidDomain: hostPidDomain(), bootId: hostBootId() },
    sweep: options.sweep,
    ...lease,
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

/**
 * The launch the drawer binds a served command's row to, read as the drawer reads it; none for a row recorded before
 * its invocation was bound to any launch.
 */
function boundLaunchOf(witness: LaunchWitness, served: Served): string | undefined {
  const token = launchBindingsOf(witness, (): void => undefined).tokenOf?.(served.callId);
  if (served.isBound === false || token === "ambiguous") {
    return undefined;
  }
  return token;
}

/**
 * Runs the call as `agy` does (the hook, then the shell through its shim), and records its row with the witness. The
 * shell is the test's own, ended with `ends`.
 */
async function serve(ends: End[], witness: LaunchWitness, served: Served): Promise<Launched> {
  const command = served.command ?? SERVE;
  const line = await announcedCommand(witness, commandCall(served.callId, command));
  const child = startShell(ends, ["bash", "-c", line], {
    env: {
      ...Bun.env,
      [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
      [CONVERSATION_VARIABLE]: CONVERSATION,
    },
  });
  await waitReady(child);
  await recorded(witness, served.callId);
  witness.noteRow?.({
    rowId: served.rowId,
    toolUseId: served.callId,
    launchName: served.callId,
    launch: boundLaunchOf(witness, served),
    taskType: "local_bash",
    isBackgrounded: true,
    description: command,
  });
  return child;
}

/** The root a translator given the runtime folder `root` makes its folders under. */
function foldersUnder(root: string): string {
  const under = recoveryRootOf(root);
  if (under === undefined) {
    throw new Error("this user has no id to name its folders by");
  }
  return under;
}

/** Runs `body` in a world of its own, and ends everything the world started. */
async function inCarriedWorld(body: (world: CarriedWorld) => Promise<void>): Promise<void> {
  const root = `/tmp/acpc.${crypto.randomUUID()}`;
  // Ended last: the folder goes after every translator and process of the world.
  const ends: End[] = [ownFolder(root)];
  try {
    await body({
      root,
      folders: foldersUnder(root),
      translator: (options: TranslatorOptions = {}): Translator => translatorIn(root, ends, options),
      process: async (session: FolderSession): Promise<TranslatorProcess> => {
        const made = translatorProcessIn(root, { ends, session });
        // It has answered once it runs: nothing is asked of a process still starting.
        await made.rows();
        return made;
      },
      serve: (witness: LaunchWitness, served: Served): Promise<Launched> => serve(ends, witness, served),
    });
  } finally {
    endEach(ends);
  }
}

/**
 * Waits until `translator` has taken over the row `rowId` of `asked`'s session, asking again until it has: a lease
 * just given back may be refused for a moment (see the head of this file). Each asking is waited out (`taken`):
 * folders are taken over a bounded batch at a time.
 */
async function taken(
  translator: Translator,
  asked: AskedSession,
  rowId: string,
): Promise<{ readonly swept: Promise<void> }> {
  let last: { readonly swept: Promise<void> } = { swept: Promise.resolve() };
  await waitFor(
    async (): Promise<boolean> => {
      const asking = translator.witnesses.takeOver(asked);
      last = asking;
      await asking.taken;
      return translator.witnesses.carried.rows().some((row) => row.rowId === rowId);
    },
    `the row ${rowId} taken over`,
    (): boolean => false,
  );
  return last;
}

/** The rows a translator holds of commands that outlived their connection. */
function rowsOf(translator: Translator): readonly string[] {
  return translator.witnesses.carried.rows().map((row) => row.rowId);
}

/** What a witness's folder says of itself now. */
async function ownerIn(witness: LaunchWitness): Promise<ReturnType<typeof ownerOf>> {
  return ownerOf(await Bun.file(`${witness.dir}/owner.json`).text());
}

/** A translator of `session` with one command running on a connection of its own, shown as the row `rowId`. */
async function servingIn(
  world: CarriedWorld,
  of: { readonly session: FolderSession; readonly rowId: string },
): Promise<{ readonly first: Translator; readonly witness: LaunchWitness; readonly shell: Launched }> {
  const first = world.translator({ session: of.session });
  const witness = first.connect();
  const shell = await world.serve(witness, { callId: "call-a", rowId: of.rowId });
  return { first, witness, shell };
}

/** The file a witness's shim recorded a call's launch in, and the start it recorded, with its form. */
function launchFileOf(
  witness: LaunchWitness,
  callId: string,
): { readonly path: string; readonly start: string; readonly form: ArrivalForm } {
  const record = readLaunchRecordSync(witness.dir, callId);
  if (record === undefined || record === "ambiguous") {
    throw new Error(`no one launch is recorded for ${callId}`);
  }
  const identity = launchIdentityOf(record.arrivals);
  if (identity.kind !== "one") {
    throw new Error(`the launch recorded for ${callId} names no one shell`);
  }
  const { start, form } = identity;
  return { path: `${witness.dir}/launches/${record.token}`, start, form };
}

/** What each row's record in the folder says of its launch, in the order of their ids. */
async function launchesSaidIn(witness: LaunchWitness): Promise<readonly (string | undefined)[]> {
  const names = await Array.fromAsync(new Bun.Glob("*.json").scan({ cwd: `${witness.dir}/rows` }));
  const texts = await Promise.all(
    names.toSorted().map((name) => Bun.file(`${witness.dir}/rows/${name}`).text()),
  );
  return texts.map((text) => stringField(parseJsonRecordLine(text.trim()), "launch"));
}

/** What a folder keeps as evidence in `folders`, by its paths from it, sorted: its records, and any stop's mark. */
async function recordsIn(
  witness: LaunchWitness,
  folders = "rows,launches,names,signalled",
): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob(`{${folders}}/**`).scan({ cwd: witness.dir }));
  return names.toSorted();
}

/** The name of a witness's folder under the world's root of folders. */
function nameOf(world: CarriedWorld, witness: LaunchWitness): string {
  return witness.dir.slice(world.folders.length + 1);
}

/** Waits until nobody holds the folder: a lease just given back may be refused for a moment (see the head). */
async function unheld(dir: string): Promise<void> {
  await waitFor(
    (): boolean => {
      const lease = hostFolderLease()?.take(dir);
      if (lease?.ok === true) {
        lease.value.release();
      }
      return lease?.ok === true;
    },
    "the folder's lease given back",
    (): boolean => false,
  );
}

/** Every file and folder under `dir`, by its path from there, sorted. */
async function namesUnder(dir: string): Promise<readonly string[]> {
  const names = await Array.fromAsync(new Bun.Glob("**").scan({ cwd: dir, dot: true, onlyFiles: false }));
  return names.toSorted();
}

/** Runs a system command to its end before anything else runs, as a test changes a mode or removes a file. */
function run(...argv: readonly string[]): void {
  const done = Bun.spawnSync([...argv], { stdout: "ignore", stderr: "pipe" });
  if (done.exitCode !== 0) {
    throw new Error(`${argv.join(" ")} failed: ${done.stderr.toString().trim()}`);
  }
}

export type { CarriedWorld, Translator };
export {
  foldersUnder,
  inCarriedWorld,
  launchesSaidIn,
  launchFileOf,
  nameOf,
  namesUnder,
  ownerIn,
  recordsIn,
  rowsOf,
  run,
  SERVE,
  serve,
  servingIn,
  taken,
  unheld,
};
