import type { BrokerPair } from "./broker-channel.ts";

/** Spawns a finished sandbox command, with the broker channel's child end as descriptor 3 when there is one. */
function spawnWithBroker(
  cmd: readonly string[],
  options: {
    readonly workspace: string;
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number | undefined;
    readonly input: string | undefined;
    readonly brokerPair: BrokerPair | undefined;
  },
): Bun.Subprocess<Blob | "ignore", "pipe", "pipe"> {
  const common = {
    cwd: options.workspace,
    env: options.env,
    ...(options.timeoutMs !== undefined && { timeout: options.timeoutMs, killSignal: "SIGKILL" as const }),
  };
  if (options.input !== undefined) {
    return Bun.spawn([...cmd], {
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
  return Bun.spawn([...cmd], { ...common, stdio });
}

export { spawnWithBroker };
