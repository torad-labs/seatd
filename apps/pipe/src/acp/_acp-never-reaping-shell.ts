import { hostSignals } from "../composition/platform.ts";
import { run } from "./_acp-carried-scene.ts";
import { endLeftGroup } from "./_acp-owned-groups.ts";
import { type End, own, ownFolder } from "./_acp-owned-processes.ts";

/**
 * Stands where `bash` is run: starts bash leading a group of its own, with the words it was given, and never reaps it,
 * as a parent that has stopped looking after its children does. The shell stops itself before it runs anything, and the
 * program writes its pid to `<program>.pid` once it has stopped, so that the test reads the shell's life, and owns its
 * group, from before the shell can leave anything in it, or end: the life of a process that has ended and is not reaped
 * cannot be read. The test lets the shell go on (`ownedStoppedGroup`).
 */
const NEVER_REAPS = `#!/usr/bin/env perl
use POSIX ":sys_wait_h";
my $shell = fork();
die unless defined $shell;
if ($shell == 0) { setpgrp(0, 0); kill "STOP", $$; exec "bash", @ARGV; die }
waitpid($shell, WUNTRACED);
open(my $said, ">", "$0.pid.tmp") or die;
print $said "$shell\n";
close($said) or die;
rename("$0.pid.tmp", "$0.pid") or die;
sleep 600;
`;

/** The program that stands where `bash` is run and never reaps it (`NEVER_REAPS`), in a folder of the test's own. */
async function neverReapingShell(): Promise<string> {
  const folder = `/tmp/seatd-never-reaps-${crypto.randomUUID()}`;
  ownFolder(folder);
  await Bun.write(`${folder}/shell`, NEVER_REAPS);
  run("chmod", "700", `${folder}/shell`);
  return `${folder}/shell`;
}

/**
 * Takes the group of the stopped shell `pgid` as the test's own: ended with the test, by the life of that pid, so that
 * nothing the shell leaves in the group outlasts it. The shell has stopped itself, so its life is read before it runs;
 * once the group is the test's, the shell goes on.
 */
function ownedStoppedGroup(pgid: number): End {
  const life = hostSignals().lifeOf(pgid);
  if (life.kind !== "known") {
    throw new Error(`the shell ${pgid} the program said has no life to read`);
  }
  const leader = { pid: pgid, exitCode: null, signalCode: null, start: life.value.start };
  const end = own(() => endLeftGroup(leader));
  const delivery = hostSignals().signal(life.value, "SIGCONT");
  if (delivery !== "sent") {
    throw new Error(`the shell ${pgid} could not be let go on: the host said ${delivery}`);
  }
  return end;
}

export { neverReapingShell, ownedStoppedGroup };
