import { describeFailure } from "../packages/client/src/client-failure.ts";
import { createSeatdClient, type SeatdClient } from "../packages/client/src/seatd-client.ts";
import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { TEMP_FOLDER } from "./environment.ts";
import { runCommand, waitFor } from "./systemd-acceptance/systemd-scope-rig.ts";

const DAEMON = Bun.fileURLToPath(new URL("../apps/feature-daemon/src/main.ts", import.meta.url));

function startDaemon(home: string, root: string): Bun.Subprocess {
  // No inherited seat, login, service notification settings, profiles, or detached holder.
  const env = Object.fromEntries([
    ["HOME", home],
    ["PATH", "/usr/bin:/bin"],
    [SEATD_VARIABLE.root.current, root],
    [SEATD_VARIABLE.terminalHolder.current, "off"],
    ["XDG_RUNTIME_DIR", Bun.env.XDG_RUNTIME_DIR],
    ["DBUS_SESSION_BUS_ADDRESS", Bun.env.DBUS_SESSION_BUS_ADDRESS],
  ]);
  return Bun.spawn([process.execPath, "--no-env-file", DAEMON], {
    cwd: home,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
}

interface PrivateDaemon {
  readonly home: string;
  connect(): Promise<SeatdClient>;
}

async function serve<Report>(
  home: string,
  signal: AbortSignal,
  measure: (instance: PrivateDaemon) => Promise<Report>,
): Promise<{ report: Report; daemon: Bun.Subprocess }> {
  const root = `${home}/state`;
  const clients: SeatdClient[] = [];
  const daemon = startDaemon(home, root);
  const stop = (): void => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      daemon.kill("SIGTERM");
    }
  };
  process.on("exit", stop);
  signal.addEventListener("abort", stop);
  try {
    // A fresh root publishes the token after binding. A BunFile probed before creation caches size zero.
    const token = await waitFor("private daemon host token", async (): Promise<string | undefined> => {
      signal.throwIfAborted();
      const exit = daemon.signalCode ?? daemon.exitCode;
      if (exit !== null) {
        throw new Error(`Private daemon exited during startup: ${exit}`);
      }
      const file = Bun.file(`${root}/host.token`);
      if (!(await file.exists())) {
        return undefined;
      }
      return (await file.text()).trim();
    });
    const connect = async (): Promise<SeatdClient> => {
      signal.throwIfAborted();
      const result = await createSeatdClient({ socketPath: `${root}/seatd.sock`, token });
      if (!result.ok) {
        throw new Error(`Private daemon handshake failed: ${describeFailure(result.error)}`);
      }
      clients.push(result.value);
      return result.value;
    };
    const report = await measure({ home, connect });
    return { report, daemon };
  } finally {
    for (const client of clients) {
      client.close();
    }
    stop();
    await daemon.exited;
    signal.removeEventListener("abort", stop);
    process.off("exit", stop);
  }
}

export async function withDaemon<Report>(
  signal: AbortSignal,
  measure: (instance: PrivateDaemon) => Promise<Report>,
): Promise<{ report: Report; daemon: Bun.Subprocess }> {
  // Keep even the per-seat inbox sockets inside the macOS Unix address limit.
  const home = (await runCommand(["mktemp", "-d", `${TEMP_FOLDER}/sfb.XXXXXXXX`])).trim();
  try {
    signal.throwIfAborted();
    return await serve(home, signal, measure);
  } finally {
    await runCommand(["/bin/rm", "-rf", "--", home]);
  }
}
