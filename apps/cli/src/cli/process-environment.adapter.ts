import type { CliEnvironment, OutWrite, StreamFacts } from "./cli-environment.types.ts";

/** What a write fails with once the reader of a pipe has gone. Bun ignores the signal and reports this. */
const BROKEN_PIPE = "EPIPE";

/**
 * Writes one line to standard output and waits for it. Probed on Bun 1.4.3: the line reaches a pipe at
 * once, a pipe whose reader has stopped reading holds the write, and this process with it, until the reader
 * reads again, and a pipe whose reader has gone rejects the write with `EPIPE`. `console.log` returns as if
 * nothing happened there, so a command that must end with its reader cannot print through it.
 */
async function writeOutLine(line: string): Promise<OutWrite> {
  try {
    await Bun.stdout.write(`${line}\n`);
    return "written";
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === BROKEN_PIPE) {
      return "closed";
    }
    throw error;
  }
}

/** Whether one of the process's output streams is a terminal, and its width when it is. */
function streamFactsOf(stream: typeof process.stdout | typeof process.stderr): StreamFacts {
  if (stream.isTTY !== true) {
    return { isTty: false, columns: undefined };
  }
  return { isTty: true, columns: stream.columns ?? undefined };
}

/** The running process as a command's environment: its variables, folder, terminal and streams. */
export function createProcessEnvironment(): CliEnvironment {
  return {
    env: Bun.env,
    cwd: process.cwd(),
    isStdinTty: process.stdin.isTTY === true,
    output: {
      out: (line: string): void => console.log(line),
      err: (line: string): void => console.error(line),
      writeOut: writeOutLine,
      drawErr: async (text: string): Promise<void> => {
        await Bun.write(Bun.stderr, text);
      },
    },
    streams: { out: streamFactsOf(process.stdout), err: streamFactsOf(process.stderr) },
    readStdin: () => Bun.stdin.text(),
    readTextFile: (path: string): Promise<string> => Bun.file(path).text(),
  };
}
