import {
  announceLaunchSync,
  createLaunchWitnessDirSync,
  forgetAnnouncementSync,
  removeLaunchWitnessDirSync,
} from "../adapters/host-files/launch-witness-files.adapter.ts";
import { ownSelfCommand } from "../adapters/host-files/pipe-self.adapter.ts";
import { ACP_LAUNCH_HOOK_FLAG } from "../pipe/pipe-model-launch.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";
import {
  launchHookReplyOf,
  launchHooksFileOf,
  launchHookVerdictOf,
  launchNameOfTask,
  launchShimOf,
  WITNESSED_SHELLS,
} from "./acp-launch-witness.policy.ts";

/*
 * The launch witness of a `seatd-pipe --acp` process (`acp-launch-witness.policy.ts`): its folder, made once before
 * `agy` starts and removed with the translator, and the hook `agy` runs from it, which is this program started as
 * `seatd-pipe --acp-launch-hook <folder>`.
 */

const DENY_SCHEDULE_FLAG = "--deny-schedule";
const PATH_VARIABLE = "PATH";
const DEFAULT_TEMP_DIR = "/tmp";

interface LaunchWitness {
  /** Given to `agy` as an added directory, so it reads the hook file there. */
  readonly dir: string;
  /** Put first on `agy`'s PATH. */
  readonly binDir: string;
  /**
   * A call that has ended launches nothing more, so what its hook announced goes. One that never launched (refused,
   * cancelled, run by a shell with no shim) would otherwise stand beside the next call with the same command, and
   * the shim, unable to tell the two apart, would record neither.
   */
  forget(callId: string): void;
  close(): void;
}

interface LaunchWitnessOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The hook refuses `agy`'s native `schedule`, which the session runs itself. */
  readonly isScheduleDenied: boolean;
  log(line: string): void;
}

function runtimeRootsOf(env: LaunchWitnessOptions["env"]): readonly string[] {
  return [env.XDG_RUNTIME_DIR, env.TMPDIR, DEFAULT_TEMP_DIR].filter(
    (root): root is string => root?.startsWith("/") === true,
  );
}

function forgetLaunch(options: LaunchWitnessOptions, dir: string, callId: string): void {
  if (launchNameOfTask(callId) !== callId) {
    return;
  }
  try {
    forgetAnnouncementSync(dir, callId);
  } catch (error: unknown) {
    options.log(`seatd-pipe: launch witness: could not forget ${callId}: ${describeError(error)}`);
  }
}

/** The witness's folder in the first runtime folder that takes it; none, said once, when none does. */
function createLaunchWitness(options: LaunchWitnessOptions): LaunchWitness | undefined {
  const { env } = options;
  const self = ownSelfCommand(undefined);
  const name = `seatd-pipe-launches-${crypto.randomUUID()}`;
  let failure = "no runtime folder";
  for (const root of runtimeRootsOf(env)) {
    const dir = `${root}/${name}`;
    const hookArgv = [self.path, ...self.leadingArgs, ACP_LAUNCH_HOOK_FLAG, dir];
    if (options.isScheduleDenied) {
      hookArgv.push(DENY_SCHEDULE_FLAG);
    }
    const shims = WITNESSED_SHELLS.flatMap((shell) => {
      const realShell = Bun.which(shell, { [PATH_VARIABLE]: env.PATH ?? "" });
      if (realShell === null) {
        return [];
      }
      return [{ name: shell, script: launchShimOf({ dir, realShell }) }];
    });
    try {
      createLaunchWitnessDirSync(root, name, {
        hooksJson: JSON.stringify(launchHooksFileOf(hookArgv)),
        shims,
      });
      return {
        dir,
        binDir: `${dir}/bin`,
        forget: (callId: string): void => forgetLaunch(options, dir, callId),
        close: (): void => removeLaunchWitnessDirSync(dir),
      };
    } catch (error: unknown) {
      failure = describeError(error);
    }
  }
  options.log(`seatd-pipe: commands will be stopped by their command line; no launch witness (${failure})`);
  return undefined;
}

/**
 * `seatd-pipe --acp-launch-hook <folder> [--deny-schedule]`, as `agy` runs it before a schedule or a command: reads
 * the call on stdin, announces a command's launch, and answers on stdout. A call it cannot read or announce is
 * allowed as it is, since `agy` fails a call whose hook fails.
 */
async function runAcpLaunchHook(argv: readonly string[]): Promise<number> {
  const [dir, ...flags] = argv;
  let reply = launchHookReplyOf({ kind: "allow", announcement: undefined });
  try {
    const input = parseJsonRecordLine(await Bun.stdin.text());
    const verdict = launchHookVerdictOf(input, { isScheduleDenied: flags.includes(DENY_SCHEDULE_FLAG) });
    if (verdict.kind === "allow" && verdict.announcement !== undefined && dir !== undefined) {
      announceLaunchSync(dir, verdict.announcement);
    }
    reply = launchHookReplyOf(verdict);
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe: launch hook: ${describeError(error)}\n`);
  }
  process.stdout.write(`${JSON.stringify(reply)}\n`);
  return 0;
}

export type { LaunchWitness };
export { createLaunchWitness, runAcpLaunchHook };
