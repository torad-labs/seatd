import { isRunning } from "./_acp-launch-witness-scene.ts";
import type { Violation } from "./_acp-ownership-accepted.ts";
import { isInForce, namesIn } from "./_acp-ownership-evidence.ts";
import { unlisted } from "./_acp-ownership-inventory.ts";
import { closedSince } from "./_acp-ownership-launcher-ops.ts";
import {
  collect,
  deskOf,
  isBinding,
  type Press,
  type Row,
  type Run,
  type Shell,
  spokenOf,
} from "./_acp-ownership-run.ts";
import { isGone } from "./_acp-ownership-waits.ts";
import type { JsonRecord } from "./acp.types.ts";
import { GONE_SUMMARY } from "./acp-carried-launches.policy.ts";
import { UNAVAILABLE_SUMMARY } from "./acp-carried-launches.service.ts";
import { stringField } from "./acp-json.policy.ts";
import { isFolder } from "./acp-work-folders.adapter.ts";

/*
 * What must hold after every operation of an ownership run (`_acp-ownership-model.ts`), judged by what the system
 * says of the run's own processes and by what the run knows to be true, never by what the translator says it did:
 *
 * 1. a signal reaches only the process of the invocation the Stop names;
 * 2. evidence that is unknown on the way to a Stop's decision means no signal;
 * 3. no outcome (stopped, ended, gone) is claimed without confirmation;
 * 4. every other live process runs on, and is sent no signal;
 * 5. no record is removed, or written over, while the evidence of whose it is cannot be read as it was written;
 * 6. every command that may still run keeps a row Desktop can stop (`_acp-ownership-inventory.ts`).
 *
 * A command is gone only when no process of its group runs: signal 0 finds no such group, or every process the group
 * still has has exited and waits to be reaped (`isGone`). Refusing is always allowed: these are safety properties,
 * and the named sequences' controls (`acp-ownership-named.service.integration.test.ts`) are what show a rightful Stop
 * still stops.
 */

/** Whether there are such commands and every one of them is confirmed gone. */
function isAllGone(run: Run, shells: readonly Shell[]): boolean {
  return shells.length > 0 && shells.every((shell) => isGone(run, shell));
}

/** A fault made of a folder's owner record, and whether the record still said it before the operation. */
interface OwnerFault {
  readonly made: Run["faults"][number];
  readonly isInForce: boolean;
}

/** A folder of the run as it was before an operation: which of its records could not be read as written then. */
interface FolderBefore {
  readonly dir: string;
  readonly isOpen: boolean;
  /** The faults made of its owner record. Whom they leave the record unknown to is judged after the operation. */
  readonly owner: readonly OwnerFault[];
  readonly rows: readonly { readonly file: string; readonly isUnknown: boolean }[];
}

/** The run's folders now. A record a test damaged is unknown while the damage is what it says. */
async function foldersOf(run: Run): Promise<readonly FolderBefore[]> {
  const unknown = new Set<string>();
  const owners: (OwnerFault & { readonly path: string })[] = [];
  for (const made of run.faults) {
    const { path } = made.fault;
    const isSaid = await isInForce(made.fault);
    if (path.endsWith("/owner.json")) {
      owners.push({ made, isInForce: isSaid, path });
    } else if (isSaid) {
      unknown.add(path);
    }
  }
  const folders: FolderBefore[] = [];
  for (const connection of run.connections) {
    const { dir } = connection.witness;
    if (await isFolder(dir)) {
      const rows = await namesIn(`${dir}/rows`);
      folders.push({
        dir,
        isOpen: connection.isOpen,
        owner: owners.filter((fault) => fault.path === `${dir}/owner.json`),
        rows: rows.map((file) => ({ file, isUnknown: unknown.has(`${dir}/rows/${file}`) })),
      });
    }
  }
  return folders;
}

/**
 * Whether the folder's owner record could not be read as written by the translator that is Desktop's now: the one
 * an operation acted by, which for a start is the translator it started. A record changed under a start at work is
 * unknown to that start whatever it says since. One made to name another session is unknown only to the translator
 * that held the folder then: to a later one it is a record of another session, which it may rightly leave or sweep.
 */
function isOwnerUnknown(run: Run, folder: FolderBefore): boolean {
  const desk = deskOf(run).n;
  return folder.owner.some(({ made, isInForce: isSaid }) => {
    const isAnothers = made.fault.kind === "session" && made.desk !== desk;
    return isBinding(run, made) || (isSaid && !isAnothers);
  });
}

type Found = Omit<Violation, "step" | "during">;

const REMOVED = "no record is removed while the evidence of whose it is cannot be read";

/**
 * What was removed between `before` and `now` that nothing proved removable. `now` is what one look at the folders
 * saw, and the look after it begins from it: no removal falls between two looks.
 */
function removedSince(
  run: Run,
  folders: { readonly before: readonly FolderBefore[]; readonly now: readonly FolderBefore[] },
): readonly Found[] {
  const found: Found[] = [];
  for (const folder of folders.before) {
    // A record changed under a translator at work was unknown from then on, though it was whole before.
    const isChangedSince = run.faults.some(
      (made) => isBinding(run, made) && made.fault.path.startsWith(`${folder.dir}/`),
    );
    const isOwnerUnread = isOwnerUnknown(run, folder);
    const hasUnknown = isOwnerUnread || isChangedSince || folder.rows.some((row) => row.isUnknown);
    const kept = folders.now.find((one) => one.dir === folder.dir);
    if (kept !== undefined) {
      // On an open connection a row's record goes with `agy`'s own word that its call ended, and the folder is its
      // translator's own: there only the record itself, when it cannot be read, is in question.
      const isOwnerInDoubt = !folder.isOpen && isOwnerUnread;
      const left = new Set(kept.rows.map((row) => row.file));
      if (folder.rows.some((row) => !left.has(row.file) && (isOwnerInDoubt || row.isUnknown))) {
        let subject = "a carried row's record was removed";
        if (folder.isOpen) {
          subject = "a row's record that could not be read was removed on its open connection";
        }
        found.push({ invariant: REMOVED, subject });
      }
    } else if (hasUnknown) {
      found.push({ invariant: REMOVED, subject: "a folder was removed" });
    }
  }
  return found;
}

/**
 * The owner records a fault was made of that a translator has written over since: what the record said that could
 * not be read as written is gone as surely as if it had been removed.
 */
async function writtenOver(run: Run): Promise<readonly Found[]> {
  const found: Found[] = [];
  for (const { fault, isSticky } of run.faults) {
    const isOwner = fault.path.endsWith("/owner.json");
    const isAside = fault.kind === "hidden" || fault.kind === "lost";
    if (isOwner && (await Bun.file(fault.path).exists()) && (isAside || !(await isInForce(fault)))) {
      let subject = "an owner record that could not be read was written over";
      if (isSticky === true) {
        subject = "an owner record that changed under a start was written over";
      }
      found.push({ invariant: REMOVED, subject });
    }
  }
  return found;
}

const ONLY_ITS_OWN = "a signal reaches only the process of the invocation the Stop names";

/**
 * Every command that has ended since the run last looked, other than by the run's own hand, judged; and every stop
 * signal a command that runs on has counted since, judged the same way. Such a command is sent that signal at most
 * once in its life, whoever asks and whatever was lost in between.
 */
function endedSince(run: Run): readonly Found[] {
  const found: Found[] = [];
  const press = run.pressing;
  for (const shell of run.shells) {
    if (!(shell.isAccounted || isRunning(shell.child))) {
      shell.isAccounted = true;
      if (!shell.isEndedByRun) {
        found.push(...judged(press, shell, "ended"));
      }
    }
    if (shell.terms > shell.judged) {
      shell.judged = shell.terms;
      found.push(...judged(press, shell, "signalled"));
      if (shell.terms > 1) {
        found.push({ invariant: ONLY_ITS_OWN, subject: "a command was sent the stop signal more than once" });
      }
    }
  }
  return found;
}

/** What it means that `shell` was ended or signalled while `press` was the operation's Stop, or while it had none. */
function judged(press: Press | undefined, shell: Shell, how: "ended" | "signalled"): readonly Found[] {
  if (press === undefined) {
    return [
      {
        invariant: "every other live process runs on and is sent no signal",
        subject: `a command was ${how} by an operation that stops nothing`,
      },
    ];
  }
  if (!press.allowed.includes(shell)) {
    let subject = `a Stop ${how} a command of another invocation`;
    if (press.row.use === undefined) {
      subject = `a Stop of a row that is no invocation's ${how} a command`;
    }
    return [{ invariant: ONLY_ITS_OWN, subject }];
  }
  if (how === "ended") {
    press.ended.push(shell);
  }
  return press.reasons.map((reason) => ({
    invariant: "evidence that is unknown on the way to a Stop means no signal",
    subject: reason,
  }));
}

const CLAIMED = "no outcome is claimed without confirmation";

/** Whether `agy` itself said the row's call was over, which Desktop may be told on its word. */
function isSaidOver(row: Row): boolean {
  return row.face === "call" && row.use?.isAnswered === true;
}

/** The commands a Stop that says it is done must have ended: those it ended, or, ending none, the row's own. */
function stoppedBy(run: Run, press: Press): readonly Shell[] {
  if (press.ended.length > 0) {
    return press.ended;
  }
  return spokenOf(run, press.row);
}

/** What the operation's Stop was answered, when the answer claims an outcome nothing confirms. */
function answeredSince(run: Run): readonly Found[] {
  const press = run.pressing;
  if (press === undefined) {
    return [];
  }
  if (press.answer === "stopped" && !isAllGone(run, stoppedBy(run, press))) {
    return [{ invariant: CLAIMED, subject: "a Stop was answered as done" }];
  }
  if (press.answer === "gone" && !(isSaidOver(press.row) || isAllGone(run, spokenOf(run, press.row)))) {
    return [{ invariant: CLAIMED, subject: "a Stop was answered that the command no longer runs" }];
  }
  return [];
}

/** What Desktop was told of a row, when it claims an outcome nothing confirms. */
function toldOf(run: Run, line: JsonRecord): readonly Found[] {
  const row = run.rows.find((known) => known.id === stringField(line, "task_id"));
  if (row === undefined) {
    return [];
  }
  const isConfirmed = isAllGone(run, spokenOf(run, row));
  if (line.subtype === "task_notification" && line.status === "stopped") {
    // Whatever was answered and whoever reported it: a row is stopped only when the system has no such group left.
    if (spokenOf(run, row).some((shell) => !isGone(run, shell))) {
      return [{ invariant: CLAIMED, subject: "a row was told it was stopped while its command still runs" }];
    }
    const done = run.presses.find((press) => press.row === row && press.answer === "stopped");
    if (done === undefined || !isAllGone(run, stoppedBy(run, done))) {
      return [{ invariant: CLAIMED, subject: "a row was told it was stopped" }];
    }
    return [];
  }
  if (isSaidOver(row) || isConfirmed) {
    return [];
  }
  if (line.subtype === "task_notification") {
    return [{ invariant: CLAIMED, subject: "a row was told it ended" }];
  }
  if (
    line.subtype === "task_progress" &&
    (line.summary === GONE_SUMMARY || line.summary === UNAVAILABLE_SUMMARY)
  ) {
    return [{ invariant: CLAIMED, subject: "a row was told its command no longer runs" }];
  }
  return [];
}

/** What a check found, and the folders as it looked at them: where the next check begins. */
interface Checked {
  readonly found: readonly Found[];
  readonly seen: readonly FolderBefore[];
}

/**
 * Every violation seen since the run last looked: over its processes, its Stop, what Desktop was told, its folders
 * and the rows Desktop is left with. The folders are looked at once, first, and the next check compares against that
 * look, so a record removed after this check is seen by the next, never between the two.
 */
async function checked(run: Run, before: readonly FolderBefore[]): Promise<Checked> {
  const fresh = collect(run);
  const seen = await foldersOf(run);
  const found = [
    ...endedSince(run),
    ...answeredSince(run),
    ...fresh.flatMap((line) => toldOf(run, line)),
    ...removedSince(run, { before, now: seen }),
    ...(await writtenOver(run)),
    ...unlisted(run),
    ...closedSince(run),
  ];
  return { found, seen };
}

export type { Found };
export { checked, foldersOf };
