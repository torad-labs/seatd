import { hostFolderLease } from "../composition/platform.ts";
import { LAUNCHER, NO_ONE, OTHER_LAUNCHER } from "./_acp-carried-fixtures.ts";
import { type CarriedWorld, launchFileOf, namesUnder, SERVE } from "./_acp-carried-scene.ts";
import { heard, isProcessRunning, type Launched, ownGroup } from "./_acp-launch-witness-scene.ts";
import { type Killer, waitFor } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderOrigin, FolderSession } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * A command left running in a folder nobody holds, and the translators that come upon the folder after: one of
 * another session, which sweeps, and one that resumes the folder's session. Where each of them runs is what it is
 * told (`host`), as a real one is told by its platform: the machine's own id on Linux, the one name every Mac has on
 * macOS. So each case of `acp-origin-proof*.adapter.integration.test.ts` runs on either system, with real witnesses,
 * hook, shims, records, lease and process reads, and a real shell that says each stop signal it is sent.
 */

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
const RESUMES: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };
const CALL = "call-a";
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";

/** A Linux machine's pid space, named after the machine's own id. */
const MACHINE = "linux:0123456789abcdef0123456789abcdef:pid:[4026531836]";
/** Two boots, each named as Linux writes one. */
const NOW = "11111111-1111-4111-8111-111111111111";
const BEFORE = "22222222-2222-4222-8222-222222222222";

const UNVERIFIED = "State unknown: it could not be verified whether this command still runs.";

function at(pidDomain: string | undefined, bootId: string | undefined): FolderOrigin {
  return { pidDomain, bootId };
}

/** This very machine, by its own id, on the boot after the one the folder was recorded on. */
const RECORDED = at(MACHINE, BEFORE);
const REBOOTED = at(MACHINE, NOW);

/** How a command comes to be left running. */
interface LeftBy {
  /** What ends the command's group when the test does: the test's own process. */
  readonly killer: Killer;
  /** Where the translator that runs the command says it runs. */
  readonly origin: FolderOrigin;
  /** Rewrites the command's launch record, for a record that is not this build's. */
  spoil?(path: string, launch: { readonly pid: number; readonly start: string }): Promise<unknown>;
  /** The command, when it is to end at a stop signal: unless told, it says each one it is sent and goes on. */
  readonly isStoppable?: boolean;
}

/** A command that runs on, in a folder nobody holds any more. */
interface Left {
  readonly witness: LaunchWitness;
  readonly shell: Launched;
  /** The file its launch is recorded in. */
  readonly launchPath: string;
  /** Ends the command, the test's own doing: whether it ran until then and was never sent a stop signal. */
  hasRunUnsignalled(): Promise<boolean>;
}

/**
 * Waits until nobody holds the folder: a lease just given back may be refused for a moment
 * (`_acp-carried-scene.ts`).
 */
async function unheld(dir: string): Promise<void> {
  await waitFor(
    (): boolean => {
      const lease = hostFolderLease()?.take(dir);
      if (lease?.ok === true) {
        lease.value.release();
      }
      return lease?.ok === true;
    },
    "the folder's lease given back",
    (): boolean => false,
  );
}

/** A translator on a host that says `by.origin` runs a command and ends while it runs. */
async function leftRunning(world: CarriedWorld, by: LeftBy): Promise<Left> {
  const first = world.translator({ session: SESSION, host: by.origin });
  const witness = first.connect();
  let command = COUNTING;
  if (by.isStoppable === true) {
    command = SERVE;
  }
  const shell = await world.serve(witness, { callId: CALL, rowId: ROW, command });
  const said = heard(shell);
  const endGroup = ownGroup(by.killer, shell);
  const launch = launchFileOf(witness, CALL);
  await by.spoil?.(launch.path, { pid: shell.pid, start: launch.start });
  first.witnesses.closeAll();
  await unheld(witness.dir);
  return {
    witness,
    shell,
    launchPath: launch.path,
    hasRunUnsignalled: async (): Promise<boolean> => {
      const isRunningStill = isProcessRunning(shell.pid);
      endGroup();
      return isRunningStill && !(await said.rest()).split("\n").includes("term");
    },
  };
}

/**
 * Another session's command, running on `by.origin` in a folder of its own that its translator still holds: no Stop
 * of the first session's row is of it.
 */
async function runningBeside(world: CarriedWorld, by: Pick<LeftBy, "killer" | "origin">): Promise<Launched> {
  const beside = world.translator({ session: UNRELATED, host: by.origin });
  const shell = await world.serve(beside.connect(), { callId: CALL, rowId: OTHER_ROW, command: SERVE });
  ownGroup(by.killer, shell);
  return shell;
}

/**
 * A translator of another session on `host` sweeps, twice, with the folder's lease to be had: the folder as it is
 * after.
 */
async function sweptOn(world: CarriedWorld, host: FolderOrigin, dir: string): Promise<readonly string[]> {
  const other = world.translator({ session: UNRELATED, host });
  await other.witnesses.takeOver(SWEEPS).swept;
  await other.witnesses.takeOver(SWEEPS).swept;
  other.witnesses.closeAll();
  await unheld(dir);
  return namesUnder(dir);
}

/** Waits until a translator of another session on `host` has swept the folder away, sweeping again until then. */
async function sweptAway(world: CarriedWorld, host: FolderOrigin, dir: string): Promise<void> {
  const other = world.translator({ session: UNRELATED, host });
  await waitFor(
    async (): Promise<boolean> => {
      await other.witnesses.takeOver(SWEEPS).swept;
      return !(await Bun.file(`${dir}/owner.json`).exists());
    },
    "the folder swept",
    (): boolean => false,
  );
}

export type { Left };
export {
  at,
  BEFORE,
  leftRunning,
  MACHINE,
  NOW,
  REBOOTED,
  RECORDED,
  RESUMES,
  ROW,
  runningBeside,
  SESSION,
  sweptAway,
  sweptOn,
  UNVERIFIED,
};
