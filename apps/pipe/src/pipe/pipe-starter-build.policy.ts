import { type BuildIdentity, starterMismatch } from "@seatd/protocol/build-identity";
import { ACP_MODE_FLAG } from "./pipe-model-launch.policy.ts";

/*
 * When `seatd-pipe` says that the seatd program that started it is another build (build-identity.ts). It says so once
 * for each translator its launcher starts, and never from a mode an agent runs on every call.
 */

/** The flag a launcher starts its Codex translator with. */
const CODEX_MODE_FLAG = "--codex";

/**
 * The modes that say it, each run once for each translator start: `--acp`, the translator a launcher starts for an
 * ACP agent, and `--codex`, the one it starts for Codex. Each is one long-lived process per start, so the line is
 * written once. The hook an agent runs before every tool call (`--acp-launch-hook`) and the start it records from that
 * hook (`--acp-launch-start`) say nothing: they run per call, and right after an install every open session's hook is
 * another build than its launcher, so they would write the line on every call, into the stderr a failed turn shows.
 */
const ONCE_PER_START_MODES: ReadonlySet<string> = new Set([ACP_MODE_FLAG, CODEX_MODE_FLAG]);

/** The line `seatd-pipe`, run as `args` by a program of build `own`, writes to stderr, or undefined for none. */
function starterMismatchLine(input: {
  readonly args: readonly string[];
  readonly own: BuildIdentity;
  readonly given: string | undefined;
}): string | undefined {
  const [mode] = input.args;
  if (mode === undefined || !ONCE_PER_START_MODES.has(mode)) {
    return undefined;
  }
  const mismatch = starterMismatch({ program: `seatd-pipe ${mode}`, own: input.own, given: input.given });
  if (mismatch === undefined) {
    return undefined;
  }
  return `seatd-pipe: ${mismatch}\n`;
}

export { CODEX_MODE_FLAG, starterMismatchLine };
