import { statSync } from "node:fs";
import { PIPE_EXEC_FLAG, pipeExecLaunch } from "@seatd/protocol/pipe-exec";
import { pipeLauncher } from "@seatd/protocol/pipe-launcher";
import { messageOf } from "@seatd/protocol/thrown-error";
import type { SeatExecPipe, TerminalCommand } from "#features/seats/seat-exec-pipe.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { usageOf } from "./managed-launcher.adapter.ts";

/*
 * The pipe terminal seats start through: this build's own, as every seatd program finds it (pipe-launcher.ts). The
 * multi-call executable and a source tree are this build, and take `--exec`. An installed `seatd-pipe` is installed
 * apart from the daemon, so it is asked what it takes, again each time its file changes, and an older one that does
 * not take `--exec` is not used: each seat's program starts by itself then, and the daemon says why once.
 *
 * A launcher runs in the seat's folder with the seat's environment, where the daemon's `--help` ran with its own. A
 * script that finds its interpreter on the PATH (`#!/usr/bin/env ...`), or that Bun runs, which reads the folder's
 * bunfig.toml and .env, could start differently in a seat than it answered, or not at all, so none is used.
 */

const SCRIPT_MARK = "#!";
const WORD_BREAK = /\s+/u;
/** Enough of a file for its `#!` line. */
const FIRST_LINE_BYTES = 256;
/** The interpreters that would make a launcher start differently in a seat's folder or with a seat's PATH. */
const SEAT_DEPENDENT_INTERPRETERS: ReadonlySet<string> = new Set(["env", "bun"]);

/** What a launcher was found to take, as its file was when it was first asked: one answer for the spawns then. */
interface Asked {
  readonly stamp: string;
  readonly isAble: Promise<boolean>;
}

/** Whether a launcher takes `--exec`, why not when it does not, and whether asking again could answer otherwise. */
interface Answer {
  readonly isAble: boolean;
  readonly why: string;
  readonly isFinal: boolean;
}

function stampOf(path: string): string {
  const file = statSync(path, { throwIfNoEntry: false });
  if (file === undefined) {
    return "absent";
  }
  return `${file.ino}:${file.mtimeMs}:${file.size}`;
}

/** The interpreter a script's `#!` line names, when it is one that depends on the seat, or undefined. */
async function seatDependentInterpreter(path: string): Promise<string | undefined> {
  const [line = ""] = (await Bun.file(path).slice(0, FIRST_LINE_BYTES).text()).split("\n");
  if (!line.startsWith(SCRIPT_MARK)) {
    return undefined;
  }
  const [interpreter = ""] = line.slice(SCRIPT_MARK.length).trim().split(WORD_BREAK);
  if (SEAT_DEPENDENT_INTERPRETERS.has(interpreter.slice(interpreter.lastIndexOf("/") + 1))) {
    return interpreter;
  }
  return undefined;
}

async function answerOf(path: string): Promise<Answer> {
  if (!path.startsWith("/") || stampOf(path) === "absent") {
    return { isAble: false, why: `there is no seatd-pipe at ${path}`, isFinal: true };
  }
  try {
    const interpreter = await seatDependentInterpreter(path);
    if (interpreter !== undefined) {
      const why = `${path} is a script that ${interpreter} runs, which would start it with each seat's PATH and folder`;
      return { isAble: false, why, isFinal: true };
    }
    if ((await usageOf(path)).includes(` ${PIPE_EXEC_FLAG} `)) {
      return { isAble: true, why: "", isFinal: true };
    }
    return { isAble: false, why: `${path} is from before terminal seats started through it`, isFinal: true };
  } catch (error: unknown) {
    // Ended from outside or out of time: that says nothing of the launcher, so the next seat asks again.
    return { isAble: false, why: `${path} did not say what it takes: ${messageOf(error)}`, isFinal: false };
  }
}

export function createSeatExecPipe(options: {
  readonly execPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logger: Logger;
}): SeatExecPipe {
  const { command } = pipeLauncher({ execPath: options.execPath, env: options.env, uid: undefined });
  const [path = ""] = command;
  let asked: Asked | undefined;
  const askNow = (stamp: string): Asked => {
    const entry: Asked = {
      stamp,
      isAble: answerOf(path).then((answer: Answer): boolean => {
        if (!answer.isAble) {
          options.logger.warn("terminal seats start their programs without the pipe", {
            reason: answer.why,
            fix: "install seatd-pipe from the same release as this daemon",
          });
        }
        if (!answer.isFinal && asked === entry) {
          asked = undefined;
        }
        return answer.isAble;
      }),
    };
    return entry;
  };
  /** Whether the pipe takes `--exec` now: this build's always, an installed one as its file says. */
  const isAble = (): Promise<boolean> => {
    if (command.length > 1) {
      return Promise.resolve(true);
    }
    const stamp = stampOf(path);
    if (asked?.stamp !== stamp) {
      asked = askNow(stamp);
    }
    return asked.isAble;
  };
  return {
    launch: async (program: TerminalCommand): Promise<TerminalCommand> => {
      if (await isAble()) {
        return pipeExecLaunch(command, program);
      }
      return program;
    },
  };
}
