import { type PipeLauncher, pipedLaunch } from "../piped-launch.ts";
import type { BrokerPair } from "./broker-channel.ts";

interface ConfinedSpawn {
  readonly workspace: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number | undefined;
  readonly input: string | undefined;
  readonly brokerPair: BrokerPair | undefined;
  /** The pipe the sandbox is started through; none for a sandbox started directly. */
  readonly launcher: PipeLauncher | undefined;
}

/**
 * How the sandbox is started. Through the pipe, the launcher leads a process group of its own with the sandbox in it,
 * and ends with this process: whoever ends the group, or this process, ends all of it.
 */
function placeOf(
  cmd: readonly string[],
  { workspace, env, input, brokerPair, launcher }: ConfinedSpawn,
): {
  readonly cmd: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly isGroupLeader: boolean;
} {
  if (launcher === undefined) {
    return { cmd: [...cmd], cwd: workspace, env, isGroupLeader: false };
  }
  const launch = pipedLaunch(launcher, {
    argv: cmd,
    cwd: workspace,
    env,
    hasInput: input !== undefined,
    hasChannel: input === undefined && brokerPair !== undefined,
    endWith: process.pid,
  });
  return { env: {}, ...launch, isGroupLeader: true };
}

/** Spawns a finished sandbox command, with the broker channel's child end as descriptor 3 when there is one. */
function spawnWithBroker(
  sandbox: readonly string[],
  options: ConfinedSpawn,
): Bun.Subprocess<Blob | "ignore", "pipe", "pipe"> {
  const { cmd, isGroupLeader, ...place } = placeOf(sandbox, options);
  const common = {
    ...place,
    detached: isGroupLeader,
    ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs, killSignal: "SIGKILL" as const }),
  };
  if (options.input !== undefined) {
    return Bun.spawn(cmd, {
      ...common,
      stdin: new Blob([options.input]),
      stdout: "pipe",
      stderr: "pipe",
    });
  }
  let stdio: ["ignore", "pipe", "pipe"] | ["ignore", "pipe", "pipe", number] = ["ignore", "pipe", "pipe"];
  if (options.brokerPair !== undefined) {
    stdio = ["ignore", "pipe", "pipe", options.brokerPair.childFd];
  }
  return Bun.spawn(cmd, { ...common, stdio });
}

export { spawnWithBroker };
