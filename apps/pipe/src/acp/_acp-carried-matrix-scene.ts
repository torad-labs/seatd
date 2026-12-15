import { replacePrivateFileSync } from "../adapters/host-files/replace-file.adapter.ts";
import { leftRunning, lose, lostWithCommand, reopened } from "./_acp-carried-rows-scene.ts";
import { run } from "./_acp-carried-scene.ts";
import type { End } from "./_acp-owned-processes.ts";
import { OPEN_CALL, type ReconnectScene } from "./_acp-reconnect-scene.ts";
import type { Launched } from "./_acp-reconnect-shells.ts";
import type { JsonRecord } from "./acp.types.ts";
import { rowOf } from "./acp-carried-records.policy.ts";
import { recordField } from "./acp-json.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";

/*
 * The ordering matrix of the carried-launch tests (`acp-carried-matrix.service.integration.test.ts`): one play, in
 * which only the order of its events changes. Two commands run under two connections of one session, each a real
 * shell with a row of its own, the earlier one carried once its `agy` is lost. A fault may be made of the earlier
 * command's evidence at a chosen point, Desktop asks to stop the two rows in a chosen order, and the session is where
 * the play says at each Stop: its second connection open, lost too, or the whole session resumed by another
 * translator. Everything is real: the session, witnesses, folders, leases, hook, shims and shells.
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

/** What a play left: the scene Desktop last spoke to, the two commands, and what each Stop was answered. */
interface Played {
  readonly scene: ReconnectScene;
  /** Every scene Desktop spoke to in the play, in order: the one the play began in, and each that resumed it. */
  readonly scenes: readonly ReconnectScene[];
  readonly earlier: Command;
  readonly later: Command;
  /** The row of another name that claims the earlier command's launch, in a play that has one. */
  readonly claimant: string | undefined;
  readonly replies: {
    readonly earlier: JsonRecord | undefined;
    readonly later: JsonRecord | undefined;
    readonly claimant: JsonRecord | undefined;
  };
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

function responseOf(reply: JsonRecord | undefined): JsonRecord | undefined {
  return recordField(reply, "response");
}

/** Plays one ordering through, and answers what it left. */
async function played(scene: ReconnectScene, started: End[], ordering: Ordering): Promise<Played> {
  const { fault, at, states } = ordering;
  const first = await lostWithCommand(scene, started);
  const earlier: Command = { row: first.row, shell: first.shell };
  const evidence = { dir: first.old.dir, row: first.row };
  const reached = (point: Point): void => {
    if (at === point) {
      unread(fault, evidence);
    }
  };
  let claimant: string | undefined;
  if (fault === "claim") {
    claimant = claimed(first.old);
  }
  reached("beforeLoss");
  await lose(scene, first.old);
  reached("afterLoss");
  const open = await reopened(scene);
  const later: Command = await leftRunning(scene, { witness: open, started, rows: 2 });
  if (fault === "duplicate") {
    await duplicated(open, { of: later.row, as: earlier.row });
  }
  let current = await moved(scene, open, { from: "live", to: states[0] });
  reached("atState");

  const order = { earlier: [earlier, later], later: [later, earlier] }[ordering.first];
  const answered = new Map<string, JsonRecord | undefined>();
  const [one, other] = order;
  if (one === undefined || other === undefined) {
    throw new Error("a play stops two rows");
  }
  const atFirst = current;
  answered.set(one.row, responseOf(await current.stop(one.row, "first")));
  reached("afterFirstStop");
  current = await moved(current, open, { from: states[0], to: states[1] });
  if (claimant !== undefined) {
    answered.set(claimant, responseOf(await current.stop(claimant, "claimant")));
  }
  answered.set(other.row, responseOf(await current.stop(other.row, "second")));
  return {
    scene: current,
    scenes: [...new Set([scene, atFirst, current])],
    earlier,
    later,
    claimant,
    replies: {
      earlier: answered.get(earlier.row),
      later: answered.get(later.row),
      claimant: answered.get(claimant ?? ""),
    },
  };
}

export type { Fault, Ordering, Played, Point, State };
export { played };
