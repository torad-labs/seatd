import { restartTranslator } from "./_acp-ownership-agent-ops.ts";
import { type Fault, faulted } from "./_acp-ownership-evidence.ts";
import type { Amid, ModelOp } from "./_acp-ownership-model-ops.ts";
import { deskOf, type Run, skipped } from "./_acp-ownership-run.ts";
import { isFolder } from "./acp-work-folders.adapter.ts";

/*
 * A folder's owner record changed under a start that is at work on the folder, for the ownership oracle
 * (`_acp-ownership-model.ts`). A start takes a folder's lease, reads its owner record and decides on it, and acts
 * only after it has read the folder's rows, a batch at a time with the event loop turning between: it writes the
 * owner record as its own when it takes the folder over, and removes the folder when it sweeps it. The stage's gate
 * (`_acp-ownership-leases.ts`) puts the change between the two, at the take the act follows, in every run alike.
 *
 * The change is made by one command that has ended before the start goes on, from what was made ready before the
 * start began. From then on the record is not the one the start read: whatever is written there afterwards, what it
 * said at the change is evidence that start never read.
 */

/** The takes of a folder's lease a start makes up to each act: one to look at it, and a second to sweep it. */
const TAKES_UP_TO: Readonly<Record<Amid["at"], number>> = { adoption: 1, removal: 2 };

/** A change made ready: the fault it makes, and the one command that makes it. */
interface Ready {
  readonly fault: Fault;
  readonly argv: readonly string[];
}

/** Makes ready the change of the owner record at `path`; nothing when no whole record is there to change. */
async function readyFor(run: Run, path: string, how: Amid["how"]): Promise<Ready | undefined> {
  if (!(await Bun.file(path).exists())) {
    return undefined;
  }
  if (how === "refused") {
    return { fault: { path, kind: how, put: "", was: "" }, argv: ["chmod", "go+r", path] };
  }
  const aside = `${run.stage.root}/amid.${run.step}`;
  if (how === "lost") {
    return { fault: { path, kind: how, put: aside, was: "" }, argv: ["mv", path, aside] };
  }
  // The record as it would say another session, made of a copy: the copy is put in its place at the gate.
  await Bun.$`cp -p ${path} ${aside}`.quiet();
  const made = await faulted(aside, how);
  if (made === undefined) {
    return undefined;
  }
  return { fault: { ...made, path }, argv: ["cp", aside, path] };
}

/**
 * The translator ends and its launcher starts another, and the owner record of a folder changes while that start is
 * at work on the folder. A start that never comes to that point changes nothing, and the gate is withdrawn.
 */
async function restartAmid(run: Run, op: Extract<ModelOp, { kind: "restart" }>, amid: Amid): Promise<void> {
  const dir = run.connections[amid.folder]?.witness.dir;
  const path = `${dir}/owner.json`;
  let ready: Ready | undefined;
  if (dir !== undefined && (await isFolder(dir)) && !run.faults.some((made) => made.fault.path === path)) {
    ready = await readyFor(run, path, amid.how);
  }
  if (dir === undefined || ready === undefined) {
    skipped(run, "there is no such folder with an owner record nothing has changed");
    await restartTranslator(run, op.start);
    return;
  }
  const { argv, fault } = ready;
  let isChanged = false;
  const withdraw = run.stage.gate(dir, {
    nth: TAKES_UP_TO[amid.at],
    change: (): void => {
      isChanged = Bun.spawnSync([...argv]).exitCode === 0;
    },
  });
  await restartTranslator(run, op.start);
  withdraw?.();
  if (!isChanged) {
    skipped(run, `the start never came to the ${amid.at} of that folder, and nothing was changed`);
    return;
  }
  run.faults.push({ fault, desk: deskOf(run).n, isSticky: true });
  run.notes.push(
    `operation ${run.step}: the owner record of folder ${amid.folder} changed before its ${amid.at}`,
  );
}

export { restartAmid };
