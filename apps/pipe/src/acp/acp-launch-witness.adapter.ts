import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { askSession } from "../adapters/host-files/agy-hook-socket.adapter.ts";
import {
  announceLaunchSync,
  readLaunchRecordSync,
  removeLaunchWitnessDirSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import {
  announceLegacyLaunchSync,
  createLaunchWitnessDirSync,
} from "../adapters/host-files/launch-witness-folder.adapter.ts";
import { ownSurvivingSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { ASKED_MARK, hooksFileOf } from "../adapters-v2/agy/agy-hooks-file.policy.ts";
import { hostBootId, hostPidDomain } from "../composition/platform.ts";
import { ACP_LAUNCH_HOOK_FLAG, ACP_LAUNCH_START_FLAG } from "../pipe/pipe-model-launch.policy.ts";
import { writeStdoutWithBackpressure } from "../pipe/pipe-output-writer.adapter.ts";
import { type FolderOrigin, generationOf } from "./acp-carried-records.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { parseJsonRecordLine, recordField, wireObject } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";
import { type LaunchIdentity, launchIdentityOf } from "./acp-launch-identity.policy.ts";
import {
  type LaunchHookVerdict,
  launchHookReplyOf,
  launchHookVerdictOf,
  launchNameOfTask,
  launchShimOf,
  shellWord,
  WITNESSED_SHELLS,
} from "./acp-launch-witness.policy.ts";
import type { WitnessedRow } from "./acp-task-lifecycle.types.ts";

/*
 * The launch witness of a `seatd-pipe --agy` process (`acp-launch-witness.policy.ts`): its private folder, and the
 * hook `agy` runs from it, which is this program started as `seatd-pipe --acp-launch-hook <folder>`. A witness made
 * here alone is removed whole with its connection; the process's witnesses keep the records of a command that
 * outlives the connection (`acp-connection-witnesses.adapter.ts`).
 */

const BOUND_LAUNCH_FLAG = "--bound-launch";
const DENY_SCHEDULE_FLAG = "--deny-schedule";
const ASK_SESSION_FLAG = "--ask-session";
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
  // Hooks and shims can outlive this translator and its `.agents/` folder, and the runtime mount may be `noexec`.
  // Name the surviving on-disk binary directly (with Linux's `" (deleted)"` stripped) rather than `/proc/<pid>/exe`.
  const self = ownSurvivingSelfCommand();
  const commandPrefix = [self.path, ...self.leadingArgs];
  const hookArgv = [...commandPrefix, ACP_LAUNCH_HOOK_FLAG, dir, BOUND_LAUNCH_FLAG, ASK_SESSION_FLAG];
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
      hooksJson: JSON.stringify(hooksFileOf(hookArgv.map(shellWord).join(" "))),
      shims,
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

/** The answer that lets a command run, once its launch is announced in the witness's folder. */
function announcedReplyOf(verdict: LaunchHookVerdict, dir: string, isBound: boolean): JsonRecord {
  if (verdict.kind === "deny" || verdict.announcement === undefined) {
    return launchHookReplyOf(verdict);
  }
  if (!isBound) {
    announceLegacyLaunchSync(dir, verdict.announcement);
    return launchHookReplyOf(verdict);
  }
  return launchHookReplyOf(verdict, {
    scope: scopeOf(dir),
    token: announceLaunchSync(dir, verdict.announcement),
  });
}

/** Asks the session about the step, and says which of its processes takes it. */
function askOf(dir: string, input: JsonRecord): Promise<JsonRecord> {
  return askSession(dir, {
    ...input,
    ...wireObject([["agyProcess", Bun.env[SEATD_VARIABLE.agyProcess.current]]]),
  });
}

/** The answer to a call: the session's, announced when it lets the call run, or a refusal it is not asked about. */
async function callReplyOf(
  input: JsonRecord,
  hook: { readonly dir: string; readonly isScheduleDenied: boolean },
): Promise<JsonRecord> {
  const { dir } = hook;
  const verdict = launchHookVerdictOf(input, hook);
  if (verdict.kind === "allow") {
    const decided = await askOf(dir, input);
    if (decided.decision === "deny") {
      return decided;
    }
    if (decided.decision !== "allow") {
      throw new Error("the session neither allowed nor denied the call");
    }
  }
  return announcedReplyOf(verdict, dir, true);
}

/** What the session answers `agy`'s step, as the hook file's shell takes it (`agy-hooks-file.policy.ts`). */
async function sessionAnswerOf(
  input: JsonRecord,
  hook: { readonly dir: string; readonly isScheduleDenied: boolean },
): Promise<string> {
  if (recordField(input, "toolCall") === undefined) {
    return JSON.stringify(await askOf(hook.dir, input));
  }
  return `${ASKED_MARK}${JSON.stringify(await callReplyOf(input, hook))}`;
}

/**
 * With `--ask-session` the session answers, and a run that could not ask it fails (`agy-hooks-file.policy.ts`). Hooks
 * registered by an older translator have no such flag and run until its `agy` ends: they announce commands, bound to
 * their invocation with `--bound-launch` or in the format before that.
 */
async function runAcpLaunchHook(argv: readonly string[]): Promise<0 | 1> {
  const [dir, ...flags] = argv;
  const isAsking = flags.includes(ASK_SESSION_FLAG);
  const isScheduleDenied = flags.includes(DENY_SCHEDULE_FLAG);
  let answer: string;
  try {
    const input = parseJsonRecordLine(await Bun.stdin.text());
    if (dir === undefined || input === undefined) {
      throw new Error("missing launch directory or input");
    }
    if (isAsking) {
      answer = await sessionAnswerOf(input, { dir, isScheduleDenied });
    } else {
      const verdict = launchHookVerdictOf(input, { isScheduleDenied });
      answer = JSON.stringify(announcedReplyOf(verdict, dir, flags.includes(BOUND_LAUNCH_FLAG)));
    }
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: launch hook: ${describeError(error)}\n`);
    if (isAsking) {
      return 1;
    }
    const reason = "Launch hook could not record the call; nothing was started.";
    answer = JSON.stringify(launchHookReplyOf({ kind: "deny", reason }));
  }
  // This process ends with the call, and `agy` reads nothing of an answer that is cut short.
  await writeStdoutWithBackpressure(new TextEncoder().encode(`${answer}\n`));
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
