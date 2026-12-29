import { reapWithThisRun } from "@seatd/host/_holder-reaper";

/* A real holder, started by its own `main.ts` on a root of its own under /tmp. */

const MAIN = `${import.meta.dir}/../src/main.ts`;

async function _collect(
  stream: ReadableStream<Uint8Array>,
  sink: { text: string; wake(): void },
): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    sink.text += decoder.decode(chunk, { stream: true });
    sink.wake();
  }
}

/** How long a holder has to say it listens, and a controller to see what a test waits for. */
export const WAIT_MS = 8000;

/** Fails with `what` when `promise` has not settled in `WAIT_MS`. */
export function within<T>(promise: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((settle: (value: T) => void, fail: (reason: Error) => void): void => {
    const timer = setTimeout((): void => fail(new Error(`timed out waiting for ${what}`)), WAIT_MS);
    promise.then(
      (value: T): void => {
        clearTimeout(timer);
        settle(value);
      },
      (reason: unknown): void => {
        clearTimeout(timer);
        fail(new Error(`failed waiting for ${what}: ${String(reason)}`));
      },
    );
  });
}

/** One holder process and its root. */
export interface RunningHolder {
  readonly root: string;
  readonly socketPath: string;
  readonly exited: Promise<number>;
  /** The holder's log lines so far, which are JSON. */
  logs(): string;
  token(): Promise<string>;
  signal(signal: "SIGTERM" | "SIGINT" | "SIGKILL"): void;
}

/**
 * Starts `main.ts` on `root`, or the entry `options.entry` names, such as a test-only composition. Settles once it
 * logs that it listens, or when it exits first.
 */
export async function startHolder(
  root: string,
  options: { readonly entry?: string } = {},
): Promise<RunningHolder> {
  const sink = { text: "", wake: (): void => undefined };
  const holder = Bun.spawn({
    cmd: [process.execPath, options.entry ?? MAIN],
    env: Object.fromEntries([
      ["SEATD_ROOT", root],
      ["PATH", "/usr/bin:/bin"],
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  reapWithThisRun(holder);
  const listening = new Promise<void>((settle: () => void): void => {
    sink.wake = (): void => {
      if (sink.text.includes("the holder is listening")) {
        settle();
      }
    };
  });
  void _collect(holder.stderr, sink).catch((error: unknown): void => {
    sink.text += `\n[stderr collection failed: ${String(error)}]\n`;
    sink.wake();
  });
  await within(Promise.race([listening, holder.exited]), "the holder to listen");
  return {
    root,
    socketPath: `${root}/holder.sock`,
    exited: holder.exited,
    logs: (): string => sink.text,
    token: (): Promise<string> => Bun.file(`${root}/holder.token`).text(),
    signal: (signal: "SIGTERM" | "SIGINT" | "SIGKILL"): void => holder.kill(signal),
  };
}

/** A fresh folder under /tmp for one test's root, and its removal. */
export function freshHome(): { readonly root: string; remove(): Promise<number> } {
  const dir = `/tmp/seatd-holder-e2e-${crypto.randomUUID()}`;
  return { root: `${dir}/root`, remove: (): Promise<number> => Bun.spawn(["rm", "-rf", dir]).exited };
}
