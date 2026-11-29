import type { ProcessSpec, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createBunTerminalAdapter } from "./seat-launcher.adapter.ts";

/** The seat a test process runs for; only the terminal holder reads it. */
function testOwner(): ProcessSpec["owner"] {
  const seat = parseSeatName("launcher-test");
  if (!seat.ok) {
    throw new Error("the test seat name is not a seat name");
  }
  return { seat: seat.value, token: "test-token", isShell: false };
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const WAIT_LIMIT_MS = 4000;

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path is not absolute: ${raw}`);
  }
  return parsed.value;
}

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

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

/** A scope name the real systemd would accept, which the launcher only passes through. */
export function scopeNamed(raw: string): ScopeName {
  const parsed = parseScopeName(raw);
  if (!parsed.ok) {
    throw new Error(`test scope name is not a seat scope: ${raw}`);
  }
  return parsed.value;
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
  const text = (): string => new TextDecoder().decode(concat(chunks));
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
    bytes: (): Uint8Array => concat(chunks),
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

/** Ends a seat a test left running, so no test leaves a process behind. */
export async function reap(seatProcess: SeatProcess): Promise<void> {
  seatProcess.signal("SIGKILL");
  await seatProcess.exited;
  seatProcess[Symbol.dispose]();
}

export const LOOP_FOREVER = "while :; do sleep 0.02; done";
