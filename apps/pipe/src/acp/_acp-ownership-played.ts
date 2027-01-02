import { isRunning } from "./_acp-launch-witness-scene.ts";
import type { Killer } from "./_acp-owned-processes.ts";
import type { Violation } from "./_acp-ownership-accepted.ts";
import { startRun } from "./_acp-ownership-agent-ops.ts";
import { applyOp } from "./_acp-ownership-model.ts";
import { checked, type Found, foldersOf } from "./_acp-ownership-model-checks.ts";
import type { ModelOp } from "./_acp-ownership-model-ops.ts";
import type { Answer, Run } from "./_acp-ownership-run.ts";
import { onStage } from "./_acp-ownership-stage.ts";
import { settled } from "./_acp-ownership-waits.ts";
import type { FolderOrigin } from "./acp-carried-records.policy.ts";
import { isFolder } from "./acp-work-folders.adapter.ts";

/*
 * One whole run of the ownership model: its operations played on a stage of their own (`_acp-ownership-model.ts`),
 * every invariant checked after each and once more at the end (`_acp-ownership-model-checks.ts`), and what the run
 * came to, for a test to judge and for whoever reads a failure.
 */

/** What a run came to: its violations, and what each of its Stops did. */
interface Played {
  readonly violations: readonly Violation[];
  /** Each Stop in order: what it came to, and how many commands of the row's own invocation its signal ended. */
  readonly stops: readonly { readonly answer: Answer; readonly ended: number }[];
  /** How many of the run's commands still run at its end. */
  readonly running: number;
  /** How many stop signals each of its commands that run on through that signal counted, in their order. */
  readonly signals: readonly number[];
  /** How many of the run's connection folders are still there at its end. */
  readonly folders: number;
  /** How many of the run's sessions their own translators had closed by its end. */
  readonly closed: number;
  /** The run as it went, a line each, for whoever reads a failure. */
  readonly trace: readonly string[];
}

/** How long a run listens at its end for what the session still says on its own timers. Nothing waits on it. */
const END_LISTEN_MS = 300;

function traceOf(run: Run, ops: readonly ModelOp[], took: readonly number[]): readonly string[] {
  return [
    ...ops.map((op, step) => `op ${step}: ${JSON.stringify(op)}, ${took[step] ?? 0} ms`),
    ...run.rows.map(
      (row) => `row ${row.n}: ${row.face} ${row.toolUseId}, of use ${row.use?.n ?? "none"}, ${row.id}`,
    ),
    ...run.shells.map(
      (shell) =>
        `command ${shell.n}: ${shell.callId} at step ${shell.step}, of use ${shell.use?.n ?? "none"}, ` +
        `running ${isRunning(shell.child)}, ended by ${shell.child.signalCode ?? "nothing"}, ` +
        `stop signals it counted ${shell.terms}`,
    ),
    ...run.presses.map(
      (press) =>
        `stop at op ${press.step} of row ${press.row.n}: ${press.answer} (${press.words}), ` +
        `ended ${press.ended.length}, may not signal because: ${press.reasons.join("; ") || "nothing"}`,
    ),
    ...run.notes,
  ];
}

/** How many of the run's connection folders are still there. */
async function foldersLeft(run: Run): Promise<number> {
  const are = await Promise.all(run.connections.map((connection) => isFolder(connection.witness.dir)));
  return are.filter((isThere) => isThere).length;
}

/** What a run came to at its end, but for its violations. */
function cameOf(run: Run, trace: readonly string[], folders: number): Omit<Played, "violations"> {
  return {
    stops: run.presses.map((press) => ({ answer: press.answer, ended: press.ended.length })),
    running: run.shells.filter((shell) => isRunning(shell.child)).length,
    signals: run.shells.filter((shell) => shell.counted !== undefined).map((shell) => shell.terms),
    folders,
    closed: run.desks.filter((desk) => desk.desk.isOver()).length,
    trace,
  };
}

/** How a run is played: on which host, and whether the test itself sends a signal no Stop asked for. */
interface Playing {
  /** The host, for the signals the run itself sends. */
  readonly host: Killer;
  /**
   * After the operation of this place, the test ends the run's first command with the signal a Stop sends, as a
   * translator that signalled the wrong group would: what the model must see, shown without one that does.
   */
  readonly strayAfter?: number | undefined;
  /** The pid space and the boot the run's translators read, when it is not the host's own. */
  readonly origin?: FolderOrigin | undefined;
}

/**
 * Plays `ops` on a stage of their own and checks every invariant after each and once more at the end. A violation is
 * reported once, at the first operation it was seen after.
 */
async function playedOver(ops: readonly ModelOp[], playing: Playing): Promise<Played> {
  const seen = new Map<string, Violation>();
  let played: Omit<Played, "violations"> = {
    stops: [],
    running: 0,
    signals: [],
    folders: 0,
    closed: 0,
    trace: [],
  };
  await onStage(
    async (stage) => {
      const run = await startRun(stage, playing.host);
      const took: number[] = [];
      const note = (found: readonly Found[], during: string): void => {
        for (const violation of found) {
          const name = `${violation.invariant}: ${violation.subject}`;
          if (!seen.has(name)) {
            seen.set(name, { ...violation, step: run.step, during });
          }
        }
      };
      let before = await foldersOf(run);
      for (const op of ops) {
        const from = Date.now();
        await applyOp(run, op);
        took.push(Date.now() - from);
        const [first] = run.shells;
        if (run.step === playing.strayAfter && first !== undefined) {
          playing.host.kill(-first.child.pid, "SIGTERM");
          await first.child.exited;
        }
        const looked = await checked(run, before);
        note(looked.found, op.kind);
        before = looked.seen;
        run.step += 1;
      }
      run.pressing = undefined;
      run.attributing = undefined;
      await settled(run);
      await Bun.sleep(END_LISTEN_MS);
      await settled(run);
      note((await checked(run, before)).found, "the end");
      played = cameOf(run, traceOf(run, ops, took), await foldersLeft(run));
    },
    playing.origin,
    ops.some((op) => op.kind === "launcher"),
  );
  return { violations: [...seen.values()], ...played };
}

export type { Played };
export { playedOver };
