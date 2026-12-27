import { afterAll, expect, test } from "bun:test";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { type DesktopWait, desktopWait } from "./_acp-desktop-wait.ts";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import {
  COMMAND,
  commandRun,
  inSessionScene,
  type SessionScene,
  served,
  taskOf,
} from "./_acp-launch-session-scene.ts";
import { intentLeftIn } from "./_acp-launch-stops-scene.ts";
import { heard, isProcessRunning, ownGroup, STEP, waitReady } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { repliesTo, stopLine } from "./_acp-stop-connection-scene.ts";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import { cameTo, stopOutcomeIn } from "./_acp-stop-outcome.ts";
import { answerStopQuestion, openStopQuestion, saidBy, stopQuestionsIn } from "./_acp-stop-question.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * A Stop that ended nothing asks the person what is to happen to the command: one that goes on after its signal, one
 * that may have been signalled already, and one whose processes cannot be proven its own. Through the real session,
 * drawer, connection stop, hook and shims, and real shells. What the person chose is done, to that command alone, and
 * nothing is done that they did not choose.
 */

afterAll(endOwned);

/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
const AT_ONCE = { observeMs: 20 } as const;
const AGAIN = "Ask it to end again";
const NOW = "End it now";
const LEAVE = "Leave it running";
const BY_AGY = "Have Gemini end it";
const STOP_TURN = "Stop the turn";

function replied(world: SessionScene, requestId: string): JsonRecord | undefined {
  return recordField(findControlReply(world.emitted, requestId), "response");
}

interface Resisting {
  readonly row: string;
  readonly pid: number;
  /** The shell of the command beside it, which no Stop names. */
  readonly beside: number;
  /** Ends the job once it has heard `sent` stop signals, and says how many it heard in all. */
  terms(sent: number): Promise<number>;
  waitForTerms(sent: number): Promise<string>;
}

/** A command that goes on through its stop signal, with the row it is shown under; a second one runs beside it. */
async function resisting(
  body: (world: SessionScene, job: Resisting) => Promise<void>,
  turnTimer?: PipeTimer,
): Promise<void> {
  const options = { ...AT_ONCE, turnTimer };
  await inSessionScene(async (world) => {
    const beside = await served(world, { callId: "call-b", step: STEP + 1, command: COMMAND });
    const shell = await served(world, { callId: "call-a", step: STEP, command: COUNTING });
    const endGroup = ownGroup(process, shell);
    try {
      await waitReady(beside);
      const said = heard(shell);
      await said.until("ready");
      const termsIn = (text: string): number => text.split("\n").filter((line) => line === "term").length;
      const waitForTerms = (sent: number): Promise<string> => said.until((text) => termsIn(text) >= sent);
      const terms = async (sent: number): Promise<number> => {
        await waitForTerms(sent);
        endGroup();
        return termsIn(await said.rest());
      };
      const row = taskRowId(world.emitted, taskOf(STEP));
      await body(world, { row, pid: shell.pid, beside: beside.pid, terms, waitForTerms });
    } finally {
      endGroup();
    }
  }, options);
}

/** What Desktop was told of a Stop the person had not decided when Desktop would wait no longer. */
interface Undecided {
  readonly before: JsonRecord | undefined;
  readonly after: JsonRecord | undefined;
  /** The rows listed from the reply on. */
  readonly listed: readonly string[];
  readonly isAsked: boolean;
  readonly ends: readonly unknown[];
}

/** Desktop ends the row on success, so it is listed again after the reply; the person is still asked. */
function stillAsked(row: string): Undecided {
  return {
    before: undefined,
    after: expect.objectContaining({ subtype: "success" }),
    listed: expect.arrayContaining([row]),
    isAsked: true,
    ends: [],
  };
}

/** A second Stop of the row whose question the person leaves open until Desktop's wait has nearly run out. */
async function undecided(world: SessionScene, row: string, wait: DesktopWait): Promise<Undecided> {
  await world.stop(row, "stop-1");
  world.send(stopLine("stop-2", row));
  await waitUntil(() => openStopQuestion(world.emitted) !== undefined, "the question");
  const before = replied(world, "stop-2");
  wait.nearlyRunOut();
  const answeredAt = world.emitted.findIndex((line) => repliesTo([line], "stop-2").length > 0);
  return {
    before,
    after: replied(world, "stop-2"),
    listed: listedRowsOf(world.emitted.slice(answeredAt)),
    isAsked: openStopQuestion(world.emitted) !== undefined,
    ends: world.ends(STEP),
  };
}

test("a person who takes longer than Desktop waits still has the command ended by force once they choose that, and the Stop is answered once", async () => {
  const wait = desktopWait();
  await resisting(async (world, { row, pid, beside }) => {
    expect(await undecided(world, row, wait)).toEqual(stillAsked(row));
    expect(isProcessRunning(pid)).toBe(true);
    answerStopQuestion(world, NOW);
    await waitUntil(() => world.ends(STEP).length > 0, "the row's end");
    expect(world.ends(STEP)).toEqual(["stopped"]);
    expect(isProcessRunning(pid)).toBe(false);
    expect(isProcessRunning(beside)).toBe(true);
    expect(listedRowsOf(world.emitted)).not.toContain(row);
    expect(repliesTo(world.emitted, "stop-2")).toHaveLength(1);
  }, wait.timer);
});

test("a person who takes longer than Desktop waits and then leaves the command running keeps it, with its row listed", async () => {
  const wait = desktopWait();
  await resisting(async (world, { row, pid, terms }) => {
    expect(await undecided(world, row, wait)).toEqual(stillAsked(row));
    answerStopQuestion(world, LEAVE);
    await waitUntil(
      () => world.logs.some((line) => line.includes("stop_task settled") && line.includes("outcome=left")),
      "the choice taken",
    );
    expect(isProcessRunning(pid)).toBe(true);
    expect(world.ends(STEP)).toEqual([]);
    expect(listedRowsOf(world.emitted)).toContain(row);
    expect(repliesTo(world.emitted, "stop-2")).toHaveLength(1);
    // The next Stop asks again, and what was left running was sent only the first Stop's signal.
    expect(await world.stop(row, "stop-3", { choice: LEAVE })).toMatchObject(cameTo("left"));
    expect(stopQuestionsIn(world.emitted)).toHaveLength(2);
    expect(await terms(1)).toBe(1);
  }, wait.timer);
});

test("a second Stop of a command that went on through the first asks what is to happen to it, and ends it by force once the person chooses that", async () => {
  await resisting(async (world, { row, pid, beside }) => {
    expect(await world.stop(row, "stop-1")).toMatchObject(cameTo("pending"));
    expect(stopQuestionsIn(world.emitted)).toEqual([]);
    expect(await world.stop(row, "stop-2", { choice: NOW })).toMatchObject(cameTo("stopped"));
    const [question] = stopQuestionsIn(world.emitted);
    expect(saidBy(question).question).toContain("was asked to end and still runs");
    expect(saidBy(question).choices).toEqual([AGAIN, NOW, LEAVE]);
    expect(isProcessRunning(pid)).toBe(false);
    expect(isProcessRunning(beside)).toBe(true);
    expect(world.ends(STEP + 1)).toEqual([]);
    expect(world.ends(STEP)).toEqual(["stopped"]);
    // What `agy` reports late of the same exit, and an answer that comes a second time, end nothing more.
    world.endTask(STEP, "failed");
    expect(world.ends(STEP)).toEqual(["stopped"]);
  });
});

test("a person who has it asked to end again, and then leaves it running, is taken at their word", async () => {
  await resisting(async (world, { row, pid, terms, waitForTerms }) => {
    expect(await world.stop(row, "stop-1")).toMatchObject(cameTo("pending"));
    // Standard signals can coalesce until the shell runs its first trap.
    await waitForTerms(1);
    expect(await world.stop(row, "stop-2", { choice: AGAIN })).toMatchObject(cameTo("pending"));
    expect(await world.stop(row, "stop-3", { choice: LEAVE })).toMatchObject(cameTo("left"));
    expect(listedRowsOf(world.emitted)).toContain(row);
    expect(isProcessRunning(pid)).toBe(true);
    expect(world.ends(STEP)).toEqual([]);
    expect(await terms(2)).toBe(2);
  });
});

test("a command that may have been signalled before is sent nothing until the person chooses, and then ends as stopped", async () => {
  await inSessionScene(
    async (world) => {
      const shell = await served(world, { callId: "call-a", step: STEP, command: COMMAND });
      await waitReady(shell);
      await intentLeftIn(world.scene.witness.dir);
      const row = taskRowId(world.emitted, taskOf(STEP));
      world.send(stopLine("stop-1", row));
      await waitUntil(() => openStopQuestion(world.emitted) !== undefined, "the question");
      expect(saidBy(openStopQuestion(world.emitted)).question).toContain(
        "not known whether it was asked to end",
      );
      expect(isProcessRunning(shell.pid)).toBe(true);
      expect(replied(world, "stop-1")).toBeUndefined();
      // Desktop took the row for stopped at the press: it is listed again while the person decides.
      expect(world.emitted.findLast((line) => line.subtype === "background_tasks_changed")).toMatchObject({
        tasks: [expect.objectContaining(Object.fromEntries([["task_id", row]]))],
      });
      answerStopQuestion(world, AGAIN);
      await waitUntil(() => replied(world, "stop-1") !== undefined, "the answer");
      expect(replied(world, "stop-1")).toMatchObject({ subtype: "success" });
      expect(world.ends(STEP)).toEqual(["stopped"]);
    },
    { observeMs: 1000 },
  );
});

test("a command that ends while the person is asked withdraws the question, and a second Stop pressed meanwhile asks nothing more", async () => {
  await resisting(async (world, { row, terms }) => {
    await world.stop(row, "stop-1");
    world.send(stopLine("stop-2", row));
    world.send(stopLine("stop-3", row));
    await waitUntil(() => openStopQuestion(world.emitted) !== undefined, "the question");
    expect(await terms(1)).toBe(1);
    await waitUntil(() => replied(world, "stop-3") !== undefined, "both answers");
    expect(openStopQuestion(world.emitted)).toBeUndefined();
    expect(stopQuestionsIn(world.emitted)).toHaveLength(1);
    expect(replied(world, "stop-2")).toMatchObject({ subtype: "success" });
    expect(replied(world, "stop-3")).toMatchObject({ subtype: "success" });
    expect(world.ends(STEP)).toEqual(["stopped"]);
  });
});

test("the question outlives the end of a turn that is not its own, and the person's own next message closes it with nothing sent", async () => {
  await resisting(async (world, { row, pid, terms }) => {
    await world.stop(row, "stop-1");
    world.send(stopLine("stop-2", row));
    await waitUntil(() => openStopQuestion(world.emitted) !== undefined, "the question");
    await world.interrupt();
    expect(openStopQuestion(world.emitted)).toBeDefined();
    expect(replied(world, "stop-2")).toBeUndefined();
    await world.say("Never mind that");
    await waitUntil(() => replied(world, "stop-2") !== undefined, "the answer");
    expect(openStopQuestion(world.emitted)).toBeUndefined();
    expect(stopOutcomeIn(world.logs, "stop-2")).toBe("pending");
    expect(listedRowsOf(world.emitted)).toContain(row);
    expect(isProcessRunning(pid)).toBe(true);
    expect(await terms(1)).toBe(1);
  });
});

test("a background command whose processes cannot be told apart is signalled by no answer: agy is asked to end it when the person chooses that", async () => {
  await inSessionScene(async (world) => {
    // In the test runner's own group: a signal to "its group" would end the runner and every test with it.
    const shell = await served(world, { callId: "call-a", step: STEP, command: COMMAND, isUngrouped: true });
    await waitReady(shell);
    const row = taskRowId(world.emitted, taskOf(STEP));
    expect(await world.stop(row, "stop-1", { choice: BY_AGY })).toMatchObject(cameTo("asked"));
    const [question] = stopQuestionsIn(world.emitted);
    expect(saidBy(question).question).toContain("cannot tell which processes");
    expect(saidBy(question).choices).toEqual([BY_AGY, LEAVE]);
    expect(world.agy.calls.filter((call) => call.method === "act")).toEqual([
      { method: "act", params: { text: expect.stringContaining(`TaskId "${taskOf(STEP)}"`) } },
    ]);
    expect(isProcessRunning(shell.pid)).toBe(true);
    expect(listedRowsOf(world.emitted)).toContain(row);
    // `agy` ends it, late: the row ends once, as `agy` reports.
    world.endTask(STEP);
    expect(world.ends(STEP)).toEqual(["completed"]);
  });
});

test("a command the turn still holds, whose launch is not known, is ended with its turn when the person chooses that", async () => {
  await inSessionScene(async (world) => {
    world.agy.emit(commandRun("call-a"));
    await waitUntil(() => world.emitted.some((line) => line.subtype === "task_started"), "the row");
    const stopped = world.stop(taskRowId(world.emitted, "call-a"), "stop-1", { choice: STOP_TURN });
    await waitUntil(() => world.agy.calls.some((call) => call.method === "stop"), "the turn stopped");
    expect(await stopped).toMatchObject(cameTo("interrupted"));
    expect(saidBy(stopQuestionsIn(world.emitted)[0]).choices).toEqual([STOP_TURN, LEAVE]);
  });
});
