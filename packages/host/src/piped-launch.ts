import { PROGRAM_ENV_VARIABLE } from "./scope-variables.ts";

/*
 * A program started through the pipe: `seatd-pipe --no-seat` starts it, records it and hands on its streams, its
 * channel, its exit code and its stops. Whoever starts a program this way builds the command here and nowhere else.
 */

/** The launcher that is the pipe, as the one who starts a program through it found it. */
export interface PipeLauncher {
  /** The command that runs the launcher. */
  readonly command: readonly string[];
  /** What the launcher itself needs, for a program that is given an environment of its own. */
  readonly env: Readonly<Record<string, string>>;
  /** The folder the program's journal is kept in. The launcher has a folder of its own for the others. */
  readonly journals?: string;
  /** What the journals of one folder may hold together, when that was set. */
  readonly journalBytes?: string;
  /** Where else the launcher may keep journals. A confined program reads none of them. */
  readonly folders?: readonly string[];
}

export interface PipedProgram {
  readonly argv: readonly string[];
  /** The folder it runs in, by its full path. */
  readonly cwd: string;
  /** Its whole environment. A program without one gets the environment its launcher is started with. */
  readonly env?: Readonly<Record<string, string>>;
  /** Whether it reads what its starter writes to the launcher. */
  readonly hasInput: boolean;
  /** Whether descriptor 3 of the launcher is the program's. */
  readonly hasChannel?: boolean;
  /** The pid of its starter, for a program of which nothing is left once it or its starter has ended. */
  readonly endWith?: number;
  /** Whether its starter stops it by a signal to the launcher's whole group. */
  readonly isStoppedAsGroup?: boolean;
}

/** How its starter starts the launcher. */
export interface PipedLaunch {
  readonly cmd: string[];
  /** Never the program's own: what runs the launcher reads settings from the folder it is started in. */
  readonly cwd: "/";
  readonly env?: Record<string, string>;
}

export function pipedLaunch(launcher: PipeLauncher, program: PipedProgram): PipedLaunch {
  const flags = ["--no-seat", "--cwd", program.cwd];
  if (launcher.journals !== undefined) {
    flags.push("--journals", launcher.journals);
  }
  if (launcher.journalBytes !== undefined) {
    flags.push("--journal-bytes", launcher.journalBytes);
  }
  if (program.isStoppedAsGroup === true) {
    flags.push("--group-stops");
  }
  if (!program.hasInput) {
    flags.push("--no-input");
  }
  if (program.hasChannel === true) {
    flags.push("--channel");
  }
  if (program.endWith !== undefined) {
    flags.push("--end-with", String(program.endWith));
  }
  return {
    cmd: [...launcher.command, ...flags, "--", ...program.argv],
    cwd: "/",
    ...(program.env !== undefined && {
      env: { ...launcher.env, [PROGRAM_ENV_VARIABLE]: JSON.stringify(program.env) },
    }),
  };
}
