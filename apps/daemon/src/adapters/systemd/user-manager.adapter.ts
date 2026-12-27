import type { UserManager } from "#features/daemon/user-manager.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { type ControlOutcome, runControlCommand } from "./run-control-command.ts";

/** Where systemctl is looked for, never on PATH, as the scope adapter looks: the daemon's PATH is operator-supplied. */
const DEFAULT_BINARY_DIRECTORIES: readonly string[] = ["/usr/bin", "/bin", "/usr/local/bin"];
/** The question runs inside the stop's deadline, so a manager that does not answer costs the drain at most this. */
const ASK_TIMEOUT_MS = 2000;
/** What `systemctl --user is-system-running` prints while the manager stops every unit it runs. */
const STOPPING_STATE = "stopping";
const IS_SYSTEM_RUNNING_ARGS: readonly string[] = ["--user", "is-system-running"];

type WhichOptions = NonNullable<Parameters<typeof Bun.which>[1]>;

function searchPathOf(directories: readonly string[]): WhichOptions {
  // The option is spelled PATH, which the naming rule reads as a property name.
  return Object.fromEntries([["PATH", directories.join(":")]]);
}

/** The manager's state as systemctl printed it, or why it printed none. */
function stateOf(outcome: ControlOutcome): { readonly state: string } | { readonly failure: string } {
  if (outcome.kind === "exited") {
    // The command exits non-zero for every state but `running`, so only the printed state is read.
    const state = outcome.stdout.trim();
    if (state.length > 0) {
      return { state };
    }
    return { failure: `systemctl printed no state: ${outcome.stderr.trim()}` };
  }
  if (outcome.kind === "killed") {
    return { failure: `systemctl was killed by ${outcome.signal}` };
  }
  return { failure: `systemctl did not answer whole: ${outcome.reason}` };
}

async function askState(options: UserManagerSystemdOptions, systemctl: string): Promise<boolean> {
  const outcome = await runControlCommand({
    argv: [systemctl, ...IS_SYSTEM_RUNNING_ARGS],
    env: options.env,
    timeoutMs: options.timeoutMs ?? ASK_TIMEOUT_MS,
  });
  const read = stateOf(outcome);
  if ("failure" in read) {
    options.logger.warn(
      "the user manager's state could not be read; this stop is taken as the daemon's own",
      {
        reason: read.failure,
      },
    );
    return false;
  }
  return read.state === STOPPING_STATE;
}

/** What the systemd user manager is asked through. */
export interface UserManagerSystemdOptions {
  /** Whether the daemon runs as a systemd service. Outside one, no user manager stops it, and nothing is asked. */
  readonly isService: boolean;
  /** The whole environment systemctl runs with; absent, it inherits the daemon's. */
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly logger: Logger;
  /** Where systemctl is looked for. Absent, the system's binary folders. */
  readonly binaryDirectories?: readonly string[];
  /** How long systemctl may take before it is killed and the answer is false. Absent, 2 s. */
  readonly timeoutMs?: number | undefined;
}

/**
 * The user's systemd, asked with `systemctl --user is-system-running`, which prints `stopping` while the
 * manager stops every unit it runs (docs/agent-integration.md section 10.3). A daemon that is no service, a systemctl
 * that is missing, and an answer that cannot be read all answer false, the last two logged.
 */
export function createUserManagerSystemd(options: UserManagerSystemdOptions): UserManager {
  const directories = options.binaryDirectories ?? DEFAULT_BINARY_DIRECTORIES;
  return {
    isStopping: (): Promise<boolean> => {
      if (!options.isService) {
        return Promise.resolve(false);
      }
      const systemctl = Bun.which("systemctl", searchPathOf(directories));
      if (systemctl === null) {
        options.logger.warn("systemctl was not found; this stop is taken as the daemon's own", {
          directories,
        });
        return Promise.resolve(false);
      }
      return askState(options, systemctl);
    },
  };
}
