import { hostSignals } from "../composition/platform.ts";
import { run } from "./_acp-carried-scene.ts";
import { tokenNamed } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  commandCall,
  type Heard,
  type Launched,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endLeftGroup } from "./_acp-owned-groups.ts";
import { type End, own, ownFolder } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";

/*
 * A launch whose shim cannot reach this build's helper, for the tests of what a stop then does: the file at the
 * helper's path is a program of the test's own, and a shim that it does not answer as the helper does records its
 * arrival itself, as the build before this one did: `<pid> <seconds>`.
 */

/** The words that run the helper in a shim, as far as the pid the shim passes it. */
const HELPER_WORDS = /'[^'\n]*'(?: '[^'\n]*')* (?="\$\$" "\$__seatd_d")/u;
/** A record that is one arrival as the build before's shim wrote it. */
const EARLIER_ARRIVAL = /^[1-9]\d* [1-9]\d*\n$/u;

/** Puts the program `script` at the helper's path of every shim of the scene, as a file replaced there would be. */
async function atHelperPath(scene: Scene, script: string): Promise<void> {
  const folder = `/tmp/seatd-earlier-helper-${crypto.randomUUID()}`;
  ownFolder(folder);
  await Bun.write(`${folder}/seatd-pipe`, `#!/bin/sh\n${script}\n`);
  run("chmod", "700", `${folder}/seatd-pipe`);
  const shims = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: scene.witness.binDir }));
  await Promise.all(
    shims.map(async (name) => {
      const path = `${scene.witness.binDir}/${name}`;
      const text = await Bun.file(path).text();
      const replaced = text.replace(HELPER_WORDS, `'${folder}/seatd-pipe' `);
      if (replaced === text) {
        throw new Error(`the shim ${name} names no helper`);
      }
      await Bun.write(path, replaced);
    }),
  );
}

/**
 * One call as `agy` makes it: the hook first, then the launch. What its shim recorded is each case's to read, so
 * no record of this build's is waited for.
 */
async function begun(
  scene: Scene,
  call: { readonly callId: string; readonly command: string },
): Promise<Launched> {
  return scene.launch(await announcedCommand(scene.witness, commandCall(call.callId, call.command)));
}

/** The file the one launch bound to a call has its arrival recorded in. */
function recordIn(scene: Scene, stops: WitnessLaunches, callId: string): string {
  const token = tokenNamed(stops, callId);
  if (token === undefined || token === "ambiguous") {
    throw new Error(`no one launch is bound to ${callId}`);
  }
  return `${scene.witness.dir}/launches/${token}`;
}

/**
 * Stands where `bash` is run: starts bash leading a group of its own, with the words it was given, and never reaps it,
 * as a parent that has stopped looking after its children does. The shell stops itself before it runs anything, and the
 * program says its pid once it has stopped, so that the test reads the shell's life, and owns its group, from before
 * the shell can leave anything in it, or end: the life of a process that has ended and is not reaped cannot be read.
 * It writes the pid to `<program>.pid` first, for a test that cannot wait for its output. The test lets the shell go
 * on (`ownedShellGroup`, `ownedStoppedGroup`).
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
$| = 1;
print "$shell\n";
sleep 600;
`;

/** The program that stands where `bash` is run and never reaps it (`NEVER_REAPS`), in a folder of the test's own. */
async function neverReapingShell(): Promise<string> {
  const folder = `/tmp/seatd-earlier-zombie-${crypto.randomUUID()}`;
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

/** Takes the group of the shell a never-reaping program started as the test's own, from the pid it said. */
async function ownedShellGroup(said: Heard): Promise<{ readonly pgid: number; readonly end: End }> {
  const pgid = Number((await said.until("\n")).split("\n")[0]);
  return { pgid, end: ownedStoppedGroup(pgid) };
}

export {
  atHelperPath,
  begun,
  EARLIER_ARRIVAL,
  neverReapingShell,
  ownedShellGroup,
  ownedStoppedGroup,
  recordIn,
};
