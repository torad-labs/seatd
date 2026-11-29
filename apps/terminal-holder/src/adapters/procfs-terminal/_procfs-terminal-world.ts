import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import type {
  LaunchBracket,
  TerminalEvidence,
  TerminalWatch,
} from "#features/terminals/terminal-evidence.port.ts";

/*
 * Real programs on real pseudo-terminals for the Linux evidence's tests, each launched through the evidence's bracket
 * as the holder's launcher does it, and closed through its watch as the launcher closes it.
 */

const SIZE = { cols: 80, rows: 24 };
const WAIT_MS = 5000;
const POLL_MS = 20;
const BASH: readonly string[] = ["/usr/bin/bash", "--noprofile", "--norc"];
const ENV = Object.fromEntries([
  ["HOME", "/tmp"],
  ["PATH", "/usr/bin:/bin"],
  ["TERM", "xterm-256color"],
]);
const encoder = new TextEncoder();
/** A bracket's after-scan is bounded by this (terminal-allocation.adapter.ts), so its difference is final after it. */
const ALLOCATION_BUDGET_MS = 100;

interface Launched {
  readonly subprocess: Bun.Subprocess;
  readonly terminal: Bun.Terminal;
  readonly watch: TerminalWatch;
  /** Types this on its terminal, which makes an observation in flight unknown, as the holder's launcher does. */
  write(text: string): void;
  /** Closes its terminal, which hangs it up, through its watch. */
  close(): Promise<void>;
  end(): Promise<void>;
}

/** Closes a launched terminal through its watch, as the launcher does: never inside another launch's bracket. */
function closeOf(watch: TerminalWatch, terminal: Bun.Terminal): Promise<void> {
  return watch.close((): void => terminal.close());
}

/** Starts `argv` on a terminal of its own inside the evidence's bracket, invalidating its watch on every read. */
function launchOn(evidence: TerminalEvidence, argv: readonly string[]): Promise<Launched> {
  return evidence.begin().then((bracket: LaunchBracket) => launchIn(bracket, argv));
}

/** Starts `argv` on a terminal of its own in a bracket the caller began. */
async function launchIn(bracket: LaunchBracket, argv: readonly string[]): Promise<Launched> {
  let watch: TerminalWatch | undefined;
  let subprocess: Bun.Subprocess;
  try {
    subprocess = Bun.spawn({
      cmd: [...argv],
      cwd: "/tmp",
      env: ENV,
      terminal: { ...SIZE, name: "xterm-256color", data: (): void => watch?.invalidate() },
    });
  } catch (error) {
    bracket.abandoned();
    throw error;
  }
  const { terminal } = subprocess;
  if (terminal === undefined) {
    bracket.abandoned();
    throw new Error("Bun started no terminal");
  }
  const launchedWatch = bracket.launched({
    pid: subprocess.pid,
    isLive: (): boolean => !terminal.closed && subprocess.exitCode === null && subprocess.signalCode === null,
  });
  watch = launchedWatch;
  await Bun.sleep(ALLOCATION_BUDGET_MS);
  const close = (): Promise<void> => closeOf(launchedWatch, terminal);
  return {
    subprocess,
    terminal,
    watch: launchedWatch,
    write: (text: string): void => {
      launchedWatch.invalidate();
      terminal.write(encoder.encode(text));
    },
    close,
    end: async (): Promise<void> => {
      await close();
      subprocess.kill("SIGKILL");
      await subprocess.exited;
    },
  };
}

/** The leader's start, as the host's process facts read it. */
function startOf(pid: number): string {
  const read = createLinuxProcessFacts().fact(pid);
  if (read.kind !== "known") {
    throw new Error(`process ${pid} has no start: ${JSON.stringify(read)}`);
  }
  return read.value.start;
}

/** Whether the watch proves a wait within `ms`. */
async function isProvenWithin(
  watch: TerminalWatch,
  options: { readonly start: string; readonly ms: number },
): Promise<boolean> {
  const deadline = Date.now() + options.ms;
  for (;;) {
    if ((await watch.observe(options.start)).hasTerminalInputWait) {
      return true;
    }
    if (Date.now() > deadline) {
      return false;
    }
    await Bun.sleep(POLL_MS);
  }
}

export type { Launched };
export { BASH, closeOf, isProvenWithin, launchIn, launchOn, POLL_MS, startOf, WAIT_MS };
