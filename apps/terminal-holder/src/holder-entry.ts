import { isVersionAsked, ownBuildIdentity, versionText } from "@seatd/protocol/build-identity";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { type HolderExitCode, runHolder } from "#composition/holder-root.ts";
import { holderHost, terminalEvidence } from "#composition/platform.ts";

const USAGE_EXIT = 64;
const HELP_EXIT = 0;
const HELP_WORDS: ReadonlySet<string> = new Set(["--help", "-h"]);
const USAGE = `usage: seatd-holder [--version]
  the seatd terminal holder, which the service manager runs: seatd-holder.service on Linux, the launchd job
  ai.torad.seatd-holder on a Mac. It takes no arguments: its environment configures it, ${SEATD_VARIABLE.root.current} naming its root
  folder (default: ~/.torad where a daemon has run, else $XDG_STATE_HOME/seatd). --version prints its version and
  which build it is; a holder keeps running the build it started as until it restarts.
  The seatd command talks to a running daemon: seatd --help.
`;

async function usageExitOf(words: readonly string[]): Promise<typeof HELP_EXIT | typeof USAGE_EXIT> {
  if (words.length === 1 && HELP_WORDS.has(words[0] ?? "")) {
    await Bun.stdout.write(USAGE);
    return HELP_EXIT;
  }
  // A terminal that has closed takes no words, and the exit code still says what they would have.
  await Bun.stderr
    .write(`seatd-holder: takes no arguments, and was given ${JSON.stringify(words)}\n${USAGE}`)
    .catch((error: unknown): unknown => error);
  return USAGE_EXIT;
}

async function runHolderEntry(words: readonly string[]): Promise<never> {
  if (isVersionAsked(words)) {
    await Bun.stdout.write(versionText(ownBuildIdentity(Bun.version), undefined));
    process.exit(HELP_EXIT);
  }
  if (words.length > 0) {
    process.exit(await usageExitOf(words));
  }
  const code: HolderExitCode = await runHolder({
    env: process.env,
    pid: process.pid,
    evidenceFor: terminalEvidence,
    hostFor: holderHost,
  });
  process.exit(code);
}

export { runHolderEntry };
