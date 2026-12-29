import type { ProcessSpec, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { absolute, testOwner } from "#kernel/_seat-names.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { createBunTerminalAdapter } from "./seat-launcher.adapter.ts";

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const WAIT_LIMIT_MS = 4000;

const SHELL = absolute("/bin/sh");
/** Variable names are upper case, which the naming rule reads as property names, so entries spell them. */
const BASE_ENV: Readonly<Record<string, string>> = Object.fromEntries([["PATH", "/usr/bin:/bin"]]);

interface StartOptions {
  readonly executable?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly size?: GridSize;
  readonly scope?: ProcessSpec["scope"];
}

function executableOf(raw: string | undefined): AbsolutePath {
  if (raw === undefined) {
    return SHELL;
  }
  return absolute(raw);
}

/** The base environment plus these variables, which win over it. */
export function envWith(
  ...entries: readonly (readonly [string, string])[]
): Readonly<Record<string, string>> {
  return Object.fromEntries([...Object.entries(BASE_ENV), ...entries]);
}

export function specOf(options: StartOptions): ProcessSpec {
  return {
    executable: executableOf(options.executable),
    args: options.args ?? [],
    cwd: absolute(options.cwd ?? "/"),
    env: options.env ?? BASE_ENV,
    size: options.size ?? { cols: DEFAULT_COLS, rows: DEFAULT_ROWS },
    scope: options.scope,
    owner: testOwner(),
  };
}

/** `sh -c <script>`, the shape most of these tests need. */
export function scriptSpec(script: string, options: StartOptions = {}): ProcessSpec {
  return specOf({ ...options, args: ["-c", script] });
}

export async function start(spec: ProcessSpec): Promise<SeatProcess> {
  const result = await createBunTerminalAdapter().spawn(spec);
  if (!result.ok) {
    throw new Error(`spawn failed: ${result.error.reason}`);
  }
  return result.value;
}

export interface Output {
  readonly chunks: readonly Uint8Array[];
  bytes(): Uint8Array;
  text(): string;
  /** Resolves when the output so far contains `needle`, and rejects with what arrived if it never does. */
  waitFor(needle: string): Promise<void>;
}

/** Attaches the seat's one listener. */
export function collect(seatProcess: SeatProcess): Output {
  const chunks: Uint8Array[] = [];
  const waiters: { needle: string; resolve(): void }[] = [];
  const text = (): string => new TextDecoder().decode(Bun.concatArrayBuffers(chunks));
  seatProcess.onData((chunk: Uint8Array): void => {
    chunks.push(chunk);
    const seen = text();
    for (const waiter of waiters.filter((candidate) => seen.includes(candidate.needle))) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  });
  return {
    chunks,
    bytes: (): Uint8Array => new Uint8Array(Bun.concatArrayBuffers(chunks)),
    text,
    waitFor: (needle: string): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (text().includes(needle)) {
          resolve();
          return;
        }
        const timer = setTimeout(
          () => reject(new Error(`no "${needle}" in ${WAIT_LIMIT_MS} ms; got ${JSON.stringify(text())}`)),
          WAIT_LIMIT_MS,
        );
        waiters.push({
          needle,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      }),
  };
}

export const LOOP_FOREVER = "while :; do sleep 0.02; done";
