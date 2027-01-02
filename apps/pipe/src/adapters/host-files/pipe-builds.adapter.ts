import { COMPILED_MODULE_ROOT } from "@seatd/protocol/compiled-program";
import {
  isPipeCandidate,
  isPipeCommand,
  pipeBuildsLine,
  type RunningPipe,
} from "../../pipe/pipe-builds.policy.ts";
import { folderNamesSync, linkTargetSync, readTextSync, realPathSync } from "./check-files.adapter.ts";

/*
 * `seatd-pipe --check --status`, which `seatd doctor` asks: which build each running pipe runs, where the system shows
 * it (Linux's /proc). It reads only, and starts nothing.
 */

const PROC = "/proc";
const USAGE_EXIT = 2;
const USAGE = "usage: seatd-pipe --check --status [--json] [--root DIR]";

/** The real path of the file this build runs from; undefined from source. */
function installedPath(): string | undefined {
  if (!import.meta.dir.startsWith(COMPILED_MODULE_ROOT)) {
    return undefined;
  }
  return realPathSync(process.execPath);
}

/** Every other running `seatd-pipe` and the path of the file it runs, or undefined where the system shows none. */
function runningPipes(): readonly RunningPipe[] | undefined {
  if (linkTargetSync(`${PROC}/self/exe`) === undefined) {
    return undefined;
  }
  const pipes: RunningPipe[] = [];
  for (const name of folderNamesSync(PROC) ?? []) {
    const pid = Number(name);
    const cmdline = readTextSync(`${PROC}/${name}/cmdline`);
    if (
      Number.isSafeInteger(pid) &&
      pid !== process.pid &&
      cmdline !== undefined &&
      isPipeCandidate(cmdline)
    ) {
      const exe = linkTargetSync(`${PROC}/${name}/exe`);
      if (isPipeCommand(cmdline, exe)) {
        pipes.push({ pid, exe });
      }
    }
  }
  return pipes;
}

/** Doctor of any release asks with a root, which nothing here is read from. */
function runPipeStatus(args: readonly string[]): 0 | 2 {
  if (!args.includes("--status")) {
    process.stderr.write(`${USAGE}\n`);
    return USAGE_EXIT;
  }
  const line = pipeBuildsLine({ installed: installedPath(), running: runningPipes() });
  if (args.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ checks: [{ ...line, remediation: line.remediation ?? null }] })}\n`,
    );
  } else {
    process.stdout.write(`${line.status} ${line.name}: ${line.detail}\n`);
  }
  return 0;
}

export { runPipeStatus };
