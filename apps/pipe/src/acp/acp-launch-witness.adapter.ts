import {
  announceLaunchSync,
  readLaunchRecordSync,
  removeLaunchWitnessDirSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import {
  announceLegacyLaunchSync,
  createLaunchWitnessDirSync,
} from "../adapters/host-files/launch-witness-folder.adapter.ts";
import { ownSelfCommand, ownSurvivingSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { hostBootId, hostLinuxPid, hostPidDomain, ownIdentity } from "../composition/platform.ts";
import { ACP_LAUNCH_HOOK_FLAG, ACP_LAUNCH_START_FLAG } from "../pipe/pipe-model-launch.policy.ts";
import { type FolderOrigin, generationOf } from "./acp-carried-records.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";
import { type LaunchIdentity, launchIdentityOf } from "./acp-launch-identity.policy.ts";
import {
  launchHookReplyOf,
  launchHooksFileOf,
  launchHookVerdictOf,
  launchNameOfTask,
  launchSelfRunnerOf,
  launchShimOf,
  WITNESSED_SHELLS,
} from "./acp-launch-witness.policy.ts";
import type { WitnessedRow } from "./acp-task-lifecycle.types.ts";

/*
 * The launch witness of a `seatd-pipe --acp` process (`acp-launch-witness.policy.ts`): its private folder, and the
 * hook `agy` runs from it, which is this program started as `seatd-pipe --acp-launch-hook <folder>`. A witness made
 * here alone is removed whole with its connection; the process's witnesses keep the records of a command that
 * outlives the connection (`acp-connection-witnesses.adapter.ts`).
 */

const BOUND_LAUNCH_FLAG = "--bound-launch";
const DENY_SCHEDULE_FLAG = "--deny-schedule";
const PATH_VARIABLE = "PATH";
const DEFAULT_TEMP_DIR = "/tmp";

interface LaunchWitness {
  /** Given to `agy` as an added directory, so it reads the hook file there. */
  readonly dir: string;
  /** Put first on `agy`'s PATH. */
  readonly binDir: string;
  /** The connection the witness is of (`generationOf`, `acp-carried-records.policy.ts`). */
  readonly generation: string;
  /** The pid space and the boot its launches are recorded in: those of the process that made it, as it read them. */
  readonly origin: FolderOrigin;
  /** Desktop was shown a row for a command of this connection; none where rows are not recorded. */
  readonly noteRow?: ((row: WitnessedRow) => void) | undefined;
  /** That row was told its end. */
  readonly noteRowEnded?: ((rowId: string) => void) | undefined;
  /** A launch of this connection is nobody's from now on; none where rows are not recorded. */
  readonly refuseLaunch?: ((token: string) => void) | undefined;
  close(): void;
}

interface LaunchWitnessOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The hook refuses `agy`'s native `schedule`, which the session runs itself. */
  readonly isScheduleDenied: boolean;
  /** The connection the witness is made for; the process's next when none is given. */
  readonly generation?: string | undefined;
  /** The folder's owner record, for a folder that may outlive its connection; none removes it whole on close. */
  readonly ownerJson?: string | undefined;
  /** The pid space and the boot the witness is made in; the platform's own unless given. */
  readonly origin?: FolderOrigin | undefined;
  log(line: string): void;
}

/** A translator's own random name: no two translators share one, on this boot or another. */
function newEpoch(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

/** The generations of one translator's connections, in the order they were made. */
interface Generations {
  readonly epoch: string;
  next(): string;
}

function createGenerations(epoch: string = newEpoch()): Generations {
  let made = 0;
  return {
    epoch,
    next: (): string => {
      made += 1;
      return generationOf(epoch, made);
    },
  };
}

/** This process's own generations: every `agy` connection it makes is named by one. */
const processGenerations: Generations = createGenerations();

/** Do not put a user's directory name into shell input. */
function scopeOf(dir: string): string {
  return new Bun.CryptoHasher("sha256").update(dir).digest("hex");
}

function runtimeRootsOf(env: LaunchWitnessOptions["env"]): readonly string[] {
  return [env.XDG_RUNTIME_DIR, env.TMPDIR, DEFAULT_TEMP_DIR].filter(
    (root): root is string => root?.startsWith("/") === true,
  );
}

/** The identity known under a Desktop name, including uncertainty; no command-line inference is made here. */
function recordedLaunchOf(
  dir: string,
  taskId: string,
): { readonly identity: LaunchIdentity; readonly names: readonly string[] } | undefined {
  const name = launchNameOfTask(taskId);
  if (name === undefined) {
    return undefined;
  }
  const record = readLaunchRecordSync(dir, name);
  if (record === undefined) {
    return undefined;
  }
  if (record === "ambiguous") {
    return { identity: { kind: "ambiguous" }, names: [] };
  }
  return { identity: launchIdentityOf(record.arrivals), names: record.names };
}

/** Where one witness's folder is made: the root it is made under, and its name there. */
interface LaunchWitnessPlace {
  readonly root: string;
  readonly name: string;
}

/** A name for a witness's folder that no other folder has. */
function newWitnessName(): string {
  return `seatd-pipe-launches-${crypto.randomUUID()}`;
}

/** The witness's folder at `place`, or why it could not be made there. */
function makeLaunchWitness(
  place: LaunchWitnessPlace,
  options: LaunchWitnessOptions & { readonly generation: string },
): { readonly witness: LaunchWitness } | { readonly failure: string } {
  const { env } = options;
  const dir = `${place.root}/${place.name}`;
  const fallback = ownSurvivingSelfCommand();
  const linuxPid = hostLinuxPid();
  let owner: ReturnType<typeof ownIdentity>;
  if (linuxPid !== undefined) {
    owner = ownIdentity();
  }
  let selfRunner: string | undefined;
  let commandPrefix: readonly string[];
  if (linuxPid !== undefined && owner !== undefined && owner.pid === linuxPid) {
    const live = ownSelfCommand(linuxPid);
    selfRunner = launchSelfRunnerOf({
      ownerPid: owner.pid,
      ownerStart: owner.start,
      live: [live.path, ...live.leadingArgs],
      fallback: [fallback.path, ...fallback.leadingArgs],
    });
    commandPrefix = [`${dir}/.agents/self`];
  } else {
    commandPrefix = [fallback.path, ...fallback.leadingArgs];
  }
  const hookArgv = [...commandPrefix, ACP_LAUNCH_HOOK_FLAG, dir, BOUND_LAUNCH_FLAG];
  if (options.isScheduleDenied) {
    hookArgv.push(DENY_SCHEDULE_FLAG);
  }
  const shims = WITNESSED_SHELLS.flatMap((shell) => {
    if (env.PATH === undefined) {
      return [];
    }
    const realShell = Bun.which(shell, { [PATH_VARIABLE]: env.PATH });
    if (realShell === null) {
      return [];
    }
    const helper = [...commandPrefix, ACP_LAUNCH_START_FLAG];
    return [{ name: shell, script: launchShimOf({ dir, realShell, scope: scopeOf(dir), helper }) }];
  });
  try {
    createLaunchWitnessDirSync(place.root, place.name, {
      hooksJson: JSON.stringify(launchHooksFileOf(hookArgv)),
      shims,
      selfRunner,
      ownerJson: options.ownerJson,
    });
  } catch (error: unknown) {
    return { failure: describeError(error) };
  }
  return {
    witness: {
      dir,
      binDir: `${dir}/bin`,
      generation: options.generation,
      origin: options.origin ?? { pidDomain: hostPidDomain(), bootId: hostBootId() },
      close: (): void => removeLaunchWitnessDirSync(dir),
    },
  };
}

/** Says, once, that no folder could be made for a connection's witness. */
function logNoWitness(options: Pick<LaunchWitnessOptions, "log">, failure: string): void {
  options.log(`seatd-pipe: cannot identify command processes for Stop Task; no launch witness (${failure})`);
}

/** The witness's folder in the first runtime folder that takes it; none, said once, when none does. */
function createLaunchWitness(options: LaunchWitnessOptions): LaunchWitness | undefined {
  const generation = options.generation ?? processGenerations.next();
  let failure = "no runtime folder";
  for (const root of runtimeRootsOf(options.env)) {
    const made = makeLaunchWitness({ root, name: newWitnessName() }, { ...options, generation });
    if ("witness" in made) {
      return made.witness;
    }
    ({ failure } = made);
  }
  logNoWitness(options, failure);
  return undefined;
}

/**
 * With --bound-launch, return the annotated command only after its invocation has a binding on disk.
 * Hooks registered by older translators have no such flag and still write their original announcement format.
 */
async function runAcpLaunchHook(argv: readonly string[]): Promise<number> {
  const [dir, ...flags] = argv;
  let reply = launchHookReplyOf({
    kind: "deny",
    reason: "Launch hook could not record the call; nothing was started.",
  });
  try {
    const input = parseJsonRecordLine(await Bun.stdin.text());
    const verdict = launchHookVerdictOf(input, { isScheduleDenied: flags.includes(DENY_SCHEDULE_FLAG) });
    let binding: { readonly scope: string; readonly token: string } | undefined;
    if (verdict.kind === "allow" && verdict.announcement !== undefined) {
      if (dir === undefined) {
        throw new Error("missing launch directory");
      }
      if (flags.includes(BOUND_LAUNCH_FLAG)) {
        binding = { scope: scopeOf(dir), token: announceLaunchSync(dir, verdict.announcement) };
      } else {
        announceLegacyLaunchSync(dir, verdict.announcement);
      }
    }
    reply = launchHookReplyOf(verdict, binding);
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: launch hook: ${describeError(error)}\n`);
  }
  process.stdout.write(`${JSON.stringify(reply)}\n`);
  return 0;
}

export type { Generations, LaunchWitness };
export {
  createGenerations,
  createLaunchWitness,
  logNoWitness,
  makeLaunchWitness,
  newWitnessName,
  processGenerations,
  recordedLaunchOf,
  runAcpLaunchHook,
  runtimeRootsOf,
};
