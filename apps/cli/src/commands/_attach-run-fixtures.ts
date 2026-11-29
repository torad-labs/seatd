import type { TerminalDimensions } from "../adapters/tty/tty.adapter.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import type { AttachChoice } from "../cli/start-command.policy.ts";
import { createFakeTerminal, type FakeTerminal, until } from "../session/_fake-terminal.ts";
import {
  type StandInDaemon,
  type StandInDaemonOptions,
  startStandInDaemon,
} from "../session/_stand-in-daemon.ts";
import { standInSocketPath } from "../session/_stand-in-wire.ts";
import type { ReconnectTiming } from "../session/attach-reconnect.service.ts";
import { TERMINAL_RESTORE } from "../session/terminal-restore.policy.ts";
import { runAttach } from "./attach.handler.ts";

/**
 * What the `seatd attach` tests share: a stand-in daemon on a real unix socket in a root folder of its own,
 * and a fake terminal for the operator's. Integration tests run at once, so each test puts away only what it
 * started itself.
 */

/** The radix that writes a random number as letters and digits, for a folder's name. */
const BASE_36 = 36;

/** A stderr line, with the terminal as it stood when the line was printed. */
interface ErrLine {
  readonly line: string;
  readonly isRawWhenPrinted: boolean;
  readonly isRestoredWhenPrinted: boolean;
}

interface AttachedRun {
  readonly daemon: StandInDaemon;
  readonly tty: FakeTerminal;
  readonly exit: Promise<number>;
  readonly errLines: ErrLine[];
}

function createTerminalOf(size: TerminalDimensions | undefined): FakeTerminal {
  if (size === undefined) {
    return createFakeTerminal();
  }
  return createFakeTerminal({ size });
}

/** What one test started, put away once it ends, however it ends. */
export type Cleanups = Array<() => Promise<void> | void>;

/** A seat or attach token is 64 hex digits long. */
export const TOKEN_LENGTH = 64;
export const TOKEN = "a".repeat(TOKEN_LENGTH);
export const SEAT = "agent-1";
export const ESC = "\u001b";
export const VIEWPORT: AttachChoice = { isRawTransport: false, isSafeRender: false };

export function isolated(body: (cleanups: Cleanups) => Promise<void>): () => Promise<void> {
  return async () => {
    const cleanups: Cleanups = [];
    try {
      await body(cleanups);
    } finally {
      while (cleanups.length > 0) {
        await cleanups.pop()?.();
      }
    }
  };
}

/** A root folder of the test's own, removed after it. */
export async function newRoot(cleanups: Cleanups): Promise<string> {
  const root = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-attach-root-${Math.random().toString(BASE_36).slice(2)}`;
  await Bun.write(`${root}/.created`, "");
  cleanups.push(async () => {
    await Bun.$`rm -rf ${root}`.quiet();
  });
  return root;
}

export function startRun(input: {
  readonly attach: AttachChoice;
  readonly root: string;
  readonly env: Environment;
  readonly size?: TerminalDimensions | undefined;
  readonly tty?: FakeTerminal | undefined;
  readonly reconnectTiming?: ReconnectTiming | undefined;
}): { readonly tty: FakeTerminal; readonly exit: Promise<number>; readonly errLines: ErrLine[] } {
  const tty = input.tty ?? createTerminalOf(input.size);
  const errLines: ErrLine[] = [];
  const exit = runAttach({
    seat: SEAT,
    attach: input.attach,
    rootFlag: input.root,
    tty,
    reconnectTiming: input.reconnectTiming,
    environment: {
      env: input.env,
      cwd: "/",
      isStdinTty: true,
      output: {
        out: () => undefined,
        err: (line: string): void => {
          errLines.push({
            line,
            isRawWhenPrinted: tty.isRaw,
            isRestoredWhenPrinted: tty.written.at(-1) === TERMINAL_RESTORE,
          });
        },
      },
      readStdin: async () => "",
    },
  });
  return { tty, exit, errLines };
}

/** The variable an attach reads its credential from: a minted attach token, spent by the attach it opens, or the seat's own. */
export type CredentialVariable = "SEATD_ATTACH_TOKEN" | "SEATD_SEAT_TOKEN";

export async function attachRun(run: {
  readonly cleanups: Cleanups;
  readonly attach: AttachChoice;
  readonly size?: TerminalDimensions;
  readonly tty?: FakeTerminal;
  readonly daemon?: StandInDaemonOptions;
  readonly reconnectTiming?: ReconnectTiming;
  /** Left out, a minted attach token. */
  readonly credential?: CredentialVariable;
}): Promise<AttachedRun> {
  const { cleanups, attach, size } = run;
  const root = await newRoot(cleanups);
  const daemon = startStandInDaemon(standInSocketPath(root), run.daemon);
  cleanups.push(() => daemon.stop());
  const { tty, exit, errLines } = startRun({
    attach,
    root,
    env: Object.fromEntries([[run.credential ?? "SEATD_ATTACH_TOKEN", TOKEN]]),
    size,
    tty: run.tty,
    reconnectTiming: run.reconnectTiming,
  });
  await daemon.attached();
  await until(() => tty.isListening, "the session to listen for keys");
  return { daemon, tty, exit, errLines };
}
