import { messageOf } from "@seatd/protocol/thrown-error";
import { SYSTEM_TIMER, within } from "./pipe-timer.service.ts";

/*
 * Releases transient Linux systemd scopes between model-switch child restarts so a replacement
 * can reuse the seat's unit name cleanly, checking `systemctl` exit status and timeout outcomes.
 */

const SYSTEMCTL_PATHS = ["/usr/bin/systemctl", "/bin/systemctl"] as const;
const SCOPE_RELEASE_TIMEOUT_MS = 10_000;

async function resolveSystemctlPath(): Promise<string | undefined> {
  const checks = await Promise.all(
    SYSTEMCTL_PATHS.map(async (candidate) => ({
      candidate,
      exists: await Bun.file(candidate).exists(),
    })),
  );
  return checks.find((entry) => entry.exists)?.candidate;
}

async function readStderrText(stream: ReadableStream<Uint8Array>): Promise<string> {
  try {
    return (await new Response(stream).text()).trim();
  } catch (error: unknown) {
    return messageOf(error);
  }
}

function reportSystemctlFailure(
  verb: "stop" | "reset-failed",
  options: { readonly scope: string; onError(line: string): void },
  code: number,
  stderrText: string,
): void {
  let detail = "";
  if (stderrText.length > 0) {
    detail = `: ${stderrText}`;
  }
  options.onError(`seatd-pipe: systemctl --user ${verb} ${options.scope} exited ${code}${detail}`);
}

async function runSystemctlVerb(
  systemctl: string,
  verb: "stop" | "reset-failed",
  options: {
    readonly scope: string;
    readonly env: Record<string, string>;
    onError(line: string): void;
    readonly timeoutMs?: number;
  },
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? SCOPE_RELEASE_TIMEOUT_MS;
  try {
    const child = Bun.spawn({
      cmd: [systemctl, "--user", verb, options.scope],
      env: options.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderrReading = readStderrText(child.stderr);
    const outcome = await within(SYSTEM_TIMER, child.exited, { milliseconds: timeoutMs });
    if (outcome.kind === "timeout") {
      child.kill();
      options.onError(`seatd-pipe: systemctl --user ${verb} ${options.scope} timed out after ${timeoutMs}ms`);
      return false;
    }
    const stderrText = await stderrReading;
    if (outcome.value !== 0 && !stderrText.includes("not loaded")) {
      reportSystemctlFailure(verb, options, outcome.value, stderrText);
      return false;
    }
    return true;
  } catch (error: unknown) {
    options.onError(`seatd-pipe: systemctl --user ${verb} ${options.scope} failed: ${messageOf(error)}`);
    return false;
  }
}

/** Stops any remaining descendants in a systemd scope and waits for it to unload before reuse. */
async function releaseSystemdScope(
  scope: string,
  env: Record<string, string>,
  onError: (line: string) => void,
): Promise<void> {
  if (!scope.endsWith(".scope")) {
    return;
  }
  const systemctl = await resolveSystemctlPath();
  if (systemctl === undefined) {
    return;
  }
  await runSystemctlVerb(systemctl, "stop", { scope, env, onError });
  await runSystemctlVerb(systemctl, "reset-failed", { scope, env, onError });
}

export { releaseSystemdScope, runSystemctlVerb };
