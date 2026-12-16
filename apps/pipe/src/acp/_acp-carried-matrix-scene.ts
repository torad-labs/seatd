import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import {
  endsOf,
  leftRunning,
  listedNow,
  lose,
  lostWithCommand,
  reopened,
} from "./_acp-carried-rows-scene.ts";
import { run } from "./_acp-carried-scene.ts";
import { isProcessRunning } from "./_acp-launch-witness-scene.ts";
import type { End } from "./_acp-owned-processes.ts";
import { OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import type { Launched } from "./_acp-reconnect-shells.ts";
import { rowOf } from "./acp-carried-records.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The ordering matrix of the carried-launch tests (`acp-carried-matrix.service.integration.test.ts`): one play, in
 * which only the order of its events changes. Two commands run under two connections of one session, each a real
 * shell with a row of its own, the earlier one carried once its `agy` is lost. A fault may be made of the earlier
 * command's evidence at a chosen point, Desktop asks to stop the two rows in a chosen order, and the session is where
 * the play says at each Stop: its second connection open, lost too, or the whole session resumed by another
 * translator. Everything is real: the session, witnesses, folders, leases, hook, shims and shells.
 *
 * A play is made a press at a time (`begun`, then `pressed`), and each press answers what it left as soon as Desktop
 * was answered: which shells run, what ended the ones that do not, what each row was told, and which rows are listed.
 * So a test holds a press to its own command before the next is made, and a Stop that reached the other command is
 * seen where it happened. A command here dies of SIGTERM at once, so one still running has been sent none.
 */

/** What is wrong with the evidence of the earlier command, if anything. */
type Fault =
  /** Nothing: two distinct launches, each its own row's. */
  | "none"
  /** The later connection's folder records a second row under the earlier row's id. */
  | "duplicate"
  /** A row of another name lays claim to the earlier command's launch. */
  | "claim"
  /** The earlier row's record cannot be read. */
  | "rowUnread"
  /** The owner record of the earlier command's folder cannot be read as one. */
  | "ownerUnread";

/** When a record is made unreadable: before or after each step of the play. */
type Point = "beforeLoss" | "afterLoss" | "atState" | "afterFirstStop";

/** Where the session is when a Stop is asked. */
type State = "live" | "detached" | "resumed";

interface Ordering {
  readonly fault: Fault;
  /** When the record is made unreadable; a duplicate and a claim are made as soon as their rows are there. */
  readonly at: Point;
  /** Whose row Desktop asks to stop first. */
  readonly first: "earlier" | "later";
  /** Where the session is at the first Stop, and at the second. */
  readonly states: readonly [State, State];
}

interface Command {
  readonly row: string;
  readonly shell: Launched;
}

/** A press of Stop: of the two commands' rows in the play's order, and between them of the claimant row, if any. */
type Press = "first" | "claimant" | "second";

/** Whose row it is: the earlier command's, the later one's, or the row that claims the earlier command's launch. */
type Role = "earlier" | "later" | "claimant";

/** What the system shows of a command's shell, and what Desktop was told of its row. */
interface Shown {
  /** Whether the shell still runs, asked of the system and of nothing under test. */
  readonly isRunning: boolean;
  /** The signal the shell died of; none while it runs. */
  readonly endedBy: Launched["signalCode"];
  /** The terminal statuses the row was told, by every scene Desktop spoke to. */
  readonly ends: readonly string[];
}

/** What a play shows at one moment. */
interface Seen {
  readonly earlier: Shown;
  readonly later: Shown;
  /** Whose rows Desktop's last list of running rows holds. */
  readonly listed: readonly Role[];
}

/** What a press left: what Desktop was answered, and what the play showed as soon as it was. */
interface Pressed {
  readonly answer: { readonly subtype: string | undefined; readonly error: string | undefined };
  readonly seen: Seen;
}

/** A play under way. */
interface Play {
  readonly ordering: Ordering;
  readonly earlier: Command;
  readonly later: Command;
  /** The row of another name that claims the earlier command's launch, in a play that has one. */
  readonly claimant: string | undefined;
  /** The earlier command's folder and row, whose records a fault is made of. */
  readonly evidence: { readonly dir: string; readonly row: string };
  /** The witness of the connection the later command was started on. */
  readonly open: LaunchWitness;
  /** Every scene Desktop spoke to so far, in order; the last is the one it speaks to now. */
  readonly scenes: ReconnectScene[];
  /** How many presses were made. */
  presses: number;
}

const CLAIMANT = "acp-task-00000000-0000-4000-8000-0000000000c1";
/** Readable beyond its owner: such a record is another's as far as anything shows, and is not read. */
const OPEN_TO_OTHERS = "644";

/** A row of another invocation's name, bound to the launch the witness recorded for the scene's call. */
function claimed(witness: LaunchWitness): string {
  const token = launchBindingsOf(witness, (): void => undefined).tokenOf?.(OPEN_CALL);
  if (token === undefined || token === "ambiguous") {
    throw new Error("the earlier command's launch was not recorded");
  }
  witness.noteRow?.({
    rowId: CLAIMANT,
    toolUseId: "another-call",
    launchName: "another-call",
    launch: token,
    taskType: "local_bash",
    isBackgrounded: true,
    description: "another row",
  });
  return CLAIMANT;
}

/** A second row under the id `as`, recorded by the witness as a row of the invocation its row `of` is of. */
async function duplicated(
  witness: LaunchWitness,
  rows: { readonly of: string; readonly as: string },
): Promise<void> {
  const record = rowOf(await Bun.file(`${witness.dir}/rows/${rows.of}.json`).text());
  if (record === undefined) {
    throw new Error("the later command's row was not recorded");
  }
  witness.noteRow?.({
    rowId: rows.as,
    toolUseId: record.toolUseId,
    launchName: record.launchName,
    launch: record.launch,
    taskType: "local_bash",
    isBackgrounded: true,
    description: "a second row of that id",
    invocation: record.invocation,
  });
}

/** Makes a record of the earlier command's folder unreadable, as the play's fault says; nothing for another fault. */
function unread(fault: Fault, earlier: { readonly dir: string; readonly row: string }): void {
  if (fault === "rowUnread") {
    run("chmod", OPEN_TO_OTHERS, `${earlier.dir}/rows/${earlier.row}.json`);
  } else if (fault === "ownerUnread") {
    replacePrivateFileSync(`${earlier.dir}/owner.json`, "{}\n");
  }
}

/** Takes the session from one state to the next: its open connection lost, or the session resumed by another translator. */
async function moved(
  scene: ReconnectScene,
  open: LaunchWitness,
  states: { readonly from: State; readonly to: State },
): Promise<ReconnectScene> {
  if (states.from === states.to) {
    return scene;
  }
  if (states.to === "detached") {
    await lose(scene, open, 1);
    return scene;
  }
  return await scene.resumed();
}

function sceneNow(play: Play): ReconnectScene {
  const scene = play.scenes.at(-1);
  if (scene === undefined) {
    throw new Error("the play has no scene");
  }
  return scene;
}

/** The session is taken to `state`, and the scene Desktop speaks to from then on is noted. */
async function taken(play: Play, states: { readonly from: State; readonly to: State }): Promise<void> {
  const next = await moved(sceneNow(play), play.open, states);
  if (!play.scenes.includes(next)) {
    play.scenes.push(next);
  }
}

/** Makes the play's fault of the earlier command's records, if `point` is where the play makes it. */
function reached(play: Pick<Play, "ordering" | "evidence">, point: Point): void {
  if (play.ordering.at === point) {
    unread(play.ordering.fault, play.evidence);
  }
}

/**
 * A play up to its first Stop: both commands running, its fault made if the play makes it by then, and the session
 * where the first Stop finds it.
 */
async function begun(scene: ReconnectScene, started: End[], ordering: Ordering): Promise<Play> {
  const { fault, states } = ordering;
  const first = await lostWithCommand(scene, started);
  const earlier: Command = { row: first.row, shell: first.shell };
  const evidence = { dir: first.old.dir, row: first.row };
  let claimant: string | undefined;
  if (fault === "claim") {
    claimant = claimed(first.old);
  }
  reached({ ordering, evidence }, "beforeLoss");
  await lose(scene, first.old);
  reached({ ordering, evidence }, "afterLoss");
  const open = await reopened(scene);
  const later: Command = await leftRunning(scene, { witness: open, started, rows: 2 });
  if (fault === "duplicate") {
    await duplicated(open, { of: later.row, as: earlier.row });
  }
  const play: Play = { ordering, earlier, later, claimant, evidence, open, scenes: [scene], presses: 0 };
  await taken(play, { from: "live", to: states[0] });
  reached(play, "atState");
  return play;
}

/** The row a press asks to stop. */
function rowAsked(play: Play, press: Press): string {
  const { earlier, later, ordering } = play;
  const inOrder = {
    earlier: { first: earlier.row, second: later.row },
    later: { first: later.row, second: earlier.row },
  }[ordering.first];
  const row = { ...inOrder, claimant: play.claimant }[press];
  if (row === undefined) {
    throw new Error(`the play has no row for its ${press} press`);
  }
  return row;
}

/** What is shown of a command now. A shell that no longer runs has ended, and what ended it is waited for. */
async function shownOf(play: Play, command: Command): Promise<Shown> {
  const isRunning = isProcessRunning(command.shell.pid);
  if (!isRunning) {
    await command.shell.exited;
  }
  const ends = play.scenes.flatMap((scene) => endsOf(scene, command.row));
  return {
    isRunning,
    endedBy: command.shell.signalCode,
    ends: ends.map((end) => stringField(end, "status") ?? "none"),
  };
}

/** What the play shows now: of each command, and of the list Desktop was last given by the scene it speaks to. */
async function seenNow(play: Play): Promise<Seen> {
  const list = listedNow(sceneNow(play));
  const rows: readonly (readonly [Role, string | undefined])[] = [
    ["earlier", play.earlier.row],
    ["later", play.later.row],
    ["claimant", play.claimant],
  ];
  return {
    earlier: await shownOf(play, play.earlier),
    later: await shownOf(play, play.later),
    listed: rows.filter(([, row]) => row !== undefined && list.includes(row)).map(([role]) => role),
  };
}

/**
 * Desktop presses Stop, and what that left. After the first press the play goes on to where its later presses find
 * the session, its fault made on the way if that is where the play makes it.
 */
async function pressed(play: Play, press: Press): Promise<Pressed> {
  const { states } = play.ordering;
  if (play.presses === 1) {
    reached(play, "afterFirstStop");
    await taken(play, { from: states[0], to: states[1] });
  }
  play.presses += 1;
  const response = recordField(await sceneNow(play).stop(rowAsked(play, press), press), "response");
  return {
    answer: { subtype: stringField(response, "subtype"), error: stringField(response, "error") },
    seen: await seenNow(play),
  };
}

export type { Fault, Ordering, Point, Press, Pressed, Role, Seen, Shown, State };
export { begun, pressed, seenNow };
