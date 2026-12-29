import type { AskedSession } from "./acp-carried-launches.policy.ts";
import { type FolderOwner, type FolderSession, ownerOf, ownerTextOf } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The folders the carried-launch tests reason about: one another translator made on this host, the launch it
 * recorded, and the launchers its session and another ran under. A launcher here is a pid and a start as one says
 * them; whether the host answers for it is asked where a translator starts (`provenanceOf`).
 */

const EPOCH_DIGITS = 32;
const OTHER_EPOCH = "1".repeat(EPOCH_DIGITS);
const PID = 4242;
const START = "48211937";
const HERE = { pidDomain: "pid:[1]", bootId: "boot-1" };
/** The launcher that ran the folder's session, and another one. */
const LAUNCHER = { pid: 3131, start: "48200000" };
const OTHER_LAUNCHER = { pid: 3131, start: "48200001" };

/** A translator started with nothing said of the sessions before it. */
const NO_ONE: AskedSession = { resumeId: undefined, succeeds: undefined, launcher: undefined };

const ROW = "acp-task-00000000-0000-4000-8000-000000000001";
const OTHER_ROW = "acp-task-00000000-0000-4000-8000-000000000002";
/** The session of the folder's translator, and one that has nothing to do with it. */
const SESSION: FolderSession = { id: "session-a", launcher: LAUNCHER };
const UNRELATED: FolderSession = { id: "session-z", launcher: OTHER_LAUNCHER };
/** It resumes the session, started by a launcher the host answered for: a resume under none takes nothing. */
const ASKED: AskedSession = { ...NO_ONE, resumeId: SESSION.id, launcher: LAUNCHER };
/** What the unrelated session asks at its start: it takes nothing of the folder's session over, and sweeps. */
const SWEEPS: AskedSession = { ...NO_ONE, resumeId: UNRELATED.id, launcher: OTHER_LAUNCHER };
const NOBODYS = {
  kind: "unresolved",
  words: "State unknown: more than one launch claims it, so it could not be verified.",
} as const;
/** The digits of the last part of a row's id. */
const ID_TAIL = 12;

function owner(over: Partial<FolderOwner> = {}): FolderOwner {
  return {
    generation: `${OTHER_EPOCH}.1`,
    origin: HERE,
    session: SESSION,
    ...over,
  };
}

/** The owner record `text`, with one thing in it changed and all else as it was written. */
function ownerWith(text: string, change: (owner: FolderOwner) => FolderOwner): string {
  const written = ownerOf(text);
  if (written === undefined) {
    throw new Error("the folder's owner record did not read as one");
  }
  return ownerTextOf(change(written));
}

/** The id of a row by a number of its own, unlike `ROW` and `OTHER_ROW` whatever the number. */
function rowNumbered(index: number): string {
  return `acp-task-00000000-0000-4000-9000-${String(index).padStart(ID_TAIL, "0")}`;
}

/** Records the row `rowNumbered(index)`: a command no launch was witnessed for, waiting by a name of its own. */
function noteFiller(witness: Pick<LaunchWitness, "noteRow">, index: number): void {
  const name = `call-filler-${index}`;
  witness.noteRow?.({
    rowId: rowNumbered(index),
    toolUseId: name,
    launchName: name,
    launch: undefined,
    taskType: "local_bash",
    isBackgrounded: true,
    description: "another command",
  });
}

export {
  ASKED,
  HERE,
  LAUNCHER,
  NO_ONE,
  NOBODYS,
  noteFiller,
  OTHER_LAUNCHER,
  OTHER_ROW,
  owner,
  ownerWith,
  PID,
  ROW,
  rowNumbered,
  SESSION,
  START,
  SWEEPS,
  UNRELATED,
};
