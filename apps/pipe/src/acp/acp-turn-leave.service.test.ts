import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  answerCall,
  beginCommand,
  endsOf,
  listedRows,
  resultsOf,
  rowsOf,
  type Scene,
  SLEEP,
  STEP_A,
  sceneOf,
  TURN_CANCELLED,
  TURN_END,
} from "./_acp-task-lifecycle-scene.ts";
import type { TurnEnd } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * What a turn's end leaves of a command still open, by whether the command could have been launched: at an interrupt,
 * or when `agy` ends the turn by its own word. A command `agy` asked leave to run, and was never told it may, was
 * never run: its row ends there and nothing is listed for it, since a row kept and listed tells Desktop a command
 * runs that never did. A command `agy` was told it may run, said is running, or asked no leave for may be running:
 * its row is told no end and stays listed, so that a command that outlives its turn is never shown as gone. Through
 * the drawer, as the session drives it; what the session tells the drawer of an answer, and the order Desktop is
 * sent the list and the turn's result in, is `acp-session-leave.service.test.ts`.
 */

afterAll(endOwned);

const CALL = "call-a";

/** `agy` asks Desktop's leave to run a command: Desktop is shown its card and a row for it. Answers that row. */
function leaveAsked(scene: Scene): string {
  const call = {
    toolCallId: CALL,
    title: "run_command",
    kind: "execute",
    rawInput: wireObject([["CommandLine", SLEEP]]),
  };
  scene.drawer.presentCallAwaitingLeave(CALL, scene.drawer.cardForCall(call, "driver"));
  return rowsOf(scene, CALL)[0] ?? "";
}

/** `agy` announces the command itself, with no hook asked, saying where it stands. */
function announced(scene: Scene, status: "pending" | "in_progress"): void {
  scene.drawer.onUpdate(
    {
      sessionUpdate: "tool_call",
      toolCallId: CALL,
      name: "run_command",
      title: SLEEP,
      kind: "execute",
      status,
      rawInput: wireObject([["CommandLine", SLEEP]]),
    },
    "driver",
  );
}

/** `agy` says the command is running. */
function saidRunning(scene: Scene): void {
  scene.drawer.onUpdate(
    { sessionUpdate: "tool_call_update", toolCallId: CALL, status: "in_progress" },
    "driver",
  );
}

/** How many lists of running rows Desktop was sent. */
function listsSent(scene: Scene): number {
  return scene.frames.filter((frame) => frame.subtype === "background_tasks_changed").length;
}

/** How `agy` ends the turn over the open call: stopped at an interrupt, or by its own word. */
interface Ending {
  readonly ended: string;
  readonly end: TurnEnd;
}
const INTERRUPT: Ending = { ended: "is interrupted", end: TURN_CANCELLED };
const ENDINGS: readonly Ending[] = [INTERRUPT, { ended: "ends by itself", end: TURN_END }];

/** A way a command comes to be open in a turn. Answers its row. */
interface Made {
  readonly how: string;
  drawn(scene: Scene): string;
}

/** `agy` was told it may not run the command. */
const REFUSED: readonly [Made, ...Made[]] = [
  {
    how: "asked through its card, which Desktop refused or was withdrawn",
    drawn: (scene: Scene): string => {
      const row = leaveAsked(scene);
      scene.drawer.noteLeaveRefused(CALL);
      return row;
    },
  },
  {
    how: "asked after agy announced it, and refused here with no card",
    drawn: (scene: Scene): string => {
      announced(scene, "pending");
      scene.drawer.noteLeaveAnswered(CALL, false);
      return rowsOf(scene, CALL)[0] ?? "";
    },
  },
  {
    how: "refused, asked again through its card, and refused again",
    drawn: (scene: Scene): string => {
      const row = leaveAsked(scene);
      scene.drawer.noteLeaveRefused(CALL);
      leaveAsked(scene);
      scene.drawer.noteLeaveRefused(CALL);
      return row;
    },
  },
];

/** The command's card is still open: `agy` has no answer. */
const UNANSWERED: readonly [Made, ...Made[]] = [
  { how: "asked through its card alone", drawn: leaveAsked },
  {
    how: "announced as pending before it was asked",
    drawn: (scene: Scene): string => {
      announced(scene, "pending");
      return leaveAsked(scene);
    },
  },
];

const NEVER_GRANTED: readonly Made[] = [...REFUSED, ...UNANSWERED];
// Asked and refused are distinct. Check both at each boundary, and every route into
// those states at cancellation, where the stopped notification is observable.
const BOTH_STATES: readonly Made[] = [REFUSED[0], UNANSWERED[0]];

interface NeverRunEnding extends Ending {
  readonly notifications: readonly string[];
  readonly paths: readonly Made[];
}
const NEVER_RUN_ENDINGS: readonly NeverRunEnding[] = [
  { ...INTERRUPT, notifications: ["stopped"], paths: NEVER_GRANTED },
  { ended: "ends by itself", end: TURN_END, notifications: [], paths: BOTH_STATES },
  {
    ended: "fails",
    end: { ...TURN_END, stopReason: undefined, error: "agy is gone" },
    notifications: [],
    paths: BOTH_STATES,
  },
];

test.each(NEVER_RUN_ENDINGS)(
  "a command never given leave retires when its turn $ended, with a stopped notice only on cancellation",
  ({ end, notifications, paths }) => {
    for (const { how, drawn } of paths) {
      const scene = sceneOf();
      const row = drawn(scene);
      expect(row, how).not.toBe("");
      scene.drawer.endTurn(end);

      expect(resultsOf(scene), how).toEqual([CALL]);
      expect(endsOf(scene, row), how).toEqual(notifications);
      expect(listsSent(scene), how).toBe(0);
      expect(scene.drawer.taskToStop(row), how).toEqual({ kind: "not_found" });
      expect(scene.drawer.lifecycleOfRow(row), how).toMatchObject({ phase: "ended" });

      // A late report cannot turn a silent retirement into a second end.
      scene.drawer.onUpdateOutsideTurn({
        sessionUpdate: "tool_call_update",
        toolCallId: CALL,
        status: "failed",
      });
      expect(endsOf(scene, row), how).toEqual(notifications);
    }
  },
);

test("closing before the turn ends silently retires every command still without leave", () => {
  for (const { drawn, how } of NEVER_GRANTED) {
    const scene = sceneOf();
    const row = drawn(scene);
    expect(row, how).not.toBe("");
    scene.drawer.close();

    expect(endsOf(scene, row), how).toEqual([]);
    expect(listsSent(scene), how).toBe(0);
    expect(scene.drawer.lifecycleOfRow(row), how).toMatchObject({ phase: "ended" });
    expect(scene.drawer.taskToStop(row), how).toEqual({ kind: "not_found" });
  }
});

const MAY_RUN: readonly Made[] = [
  {
    how: "agy was told it may run",
    drawn: (scene: Scene): string => {
      const row = leaveAsked(scene);
      scene.drawer.noteLeaveGiven(CALL);
      return row;
    },
  },
  {
    how: "agy was told it may run, and said is running",
    drawn: (scene: Scene): string => {
      const row = leaveAsked(scene);
      scene.drawer.noteLeaveGiven(CALL);
      saidRunning(scene);
      return row;
    },
  },
  {
    how: "agy said is running while its card was unanswered",
    drawn: (scene: Scene): string => {
      const row = leaveAsked(scene);
      saidRunning(scene);
      return row;
    },
  },
  {
    how: "agy announced as running before it asked leave for it",
    drawn: (scene: Scene): string => {
      announced(scene, "in_progress");
      return leaveAsked(scene);
    },
  },
  {
    how: "agy was told it may run, and then asked leave for again",
    drawn: (scene: Scene): string => {
      const row = leaveAsked(scene);
      scene.drawer.noteLeaveGiven(CALL);
      leaveAsked(scene);
      return row;
    },
  },
  {
    how: "agy was told here it may run, with no card",
    drawn: (scene: Scene): string => {
      announced(scene, "pending");
      scene.drawer.noteLeaveAnswered(CALL, true);
      return rowsOf(scene, CALL)[0] ?? "";
    },
  },
  {
    how: "agy said is running, and then was refused leave for here, with no card",
    drawn: (scene: Scene): string => {
      announced(scene, "in_progress");
      scene.drawer.noteLeaveAnswered(CALL, false);
      return rowsOf(scene, CALL)[0] ?? "";
    },
  },
  {
    how: "agy was told it may run, and then was refused leave for here, with no card",
    drawn: (scene: Scene): string => {
      const row = leaveAsked(scene);
      scene.drawer.noteLeaveGiven(CALL);
      scene.drawer.noteLeaveAnswered(CALL, false);
      return row;
    },
  },
  {
    how: "agy was refused leave for here, with no card, before it announced it",
    drawn: (scene: Scene): string => {
      scene.drawer.noteLeaveAnswered(CALL, false);
      announced(scene, "pending");
      return rowsOf(scene, CALL)[0] ?? "";
    },
  },
  {
    how: "agy asked no leave for",
    drawn: (scene: Scene): string => {
      beginCommand(scene, { id: CALL, step: STEP_A, command: SLEEP, isAnnounced: false });
      return rowsOf(scene, CALL)[0] ?? "";
    },
  },
];

test.each(ENDINGS)("an open command that may have run stays listed when its turn $ended", ({ end }) => {
  for (const { drawn, how } of MAY_RUN) {
    const scene = sceneOf();
    const row = drawn(scene);
    expect(row, how).not.toBe("");
    scene.drawer.endTurn(end);

    expect(resultsOf(scene), how).toEqual([CALL]);
    expect(endsOf(scene, row), how).toEqual([]);
    expect(listedRows(scene), how).toEqual([row]);
    expect(scene.drawer.lifecycleOfRow(row), how).toMatchObject({ phase: "unconfirmed" });
  }
});

test("agy's word on a command it was told it may not run ends it as one that never ran, and tells no failed task", () => {
  for (const { drawn, how } of REFUSED) {
    const scene = sceneOf();
    const row = drawn(scene);
    expect(row, how).not.toBe("");
    answerCall(scene, { id: CALL, text: "Not allowed.", status: "failed" });

    expect(resultsOf(scene), how).toEqual([CALL]);
    expect(endsOf(scene, row), how).toEqual([]);
    expect(scene.drawer.taskToStop(row), how).toEqual({ kind: "not_found" });
    expect(scene.drawer.lifecycleOfRow(row), how).toMatchObject({ phase: "ended" });
  }
});
