import { expect, test } from "bun:test";
import { findControlReply, taskRowId, updateEnvelope } from "./_acp-fake.ts";
import {
  endsOf,
  openingAgy,
  repliesTo,
  resultsOf,
  sessionOver,
  stopLine,
} from "./_acp-stop-connection-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { CommandStopResult, CommandStopTarget, ConnectionLaunches } from "./acp-session-deps.types.ts";

/*
 * A Desktop command `stop_task` is answered by the connection that was live when it was asked, and the process
 * table's answer may come after that connection was replaced. The task ends as stopped only in the drawer that asked,
 * while it is the session's: a new connection's drawer may hold a call of the same id that nothing stopped, and a
 * closed drawer has nothing to tell Desktop. The control is answered once.
 */

function commandRun(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call",
    toolCallId: "bash-1",
    name: "run_command",
    title: "Run tests",
    kind: "execute",
    rawInput: wireObject([["CommandLine", "bun test"]]),
  });
}

function commandFailed(): JsonRecord {
  return updateEnvelope({
    sessionUpdate: "tool_call_update",
    toolCallId: "bash-1",
    status: "failed",
    content: [{ type: "content", content: { type: "text", text: "exit 1" } }],
  });
}

test("a command stop answered after its connection was replaced is answered once and ends nothing in the new drawer", async () => {
  const processTable = Promise.withResolvers<CommandStopResult>();
  const asked: CommandStopTarget[] = [];
  const launches: ConnectionLaunches = {
    stopCommand: (target: CommandStopTarget): Promise<CommandStopResult> => {
      asked.push(target);
      return processTable.promise;
    },
  };
  const firstTurn = Promise.withResolvers<AcpAnswer>();
  const secondTurn = Promise.withResolvers<AcpAnswer>();
  const old = openingAgy({ updates: [commandRun()], end: firstTurn.promise }, launches);
  // The resumed conversation runs a call under the very id the old one stopped.
  const next = openingAgy({ updates: [commandRun()], end: secondTurn.promise });
  const session = sessionOver([old, next]);
  const { emitted } = session.harness;
  const started = (): number => emitted.filter((line) => line.subtype === "task_started").length;

  session.say("Run tests");
  await waitUntil(() => started() === 1, "the first call's task");
  session.ask(stopLine("stop-1", taskRowId(emitted, "bash-1")));
  await waitUntil(() => asked.length === 1, "the stop reaching the old connection's process table");

  // `agy` dies with the stop unanswered, and the conversation goes on in a new one that runs the same call id.
  old.closeIncoming();
  firstTurn.resolve({ kind: "ended" });
  await waitUntil(() => resultsOf(emitted) === 1, "the dead turn's end");
  session.say("Run them again");
  await waitUntil(() => started() === 2, "the resumed call's task");
  const resumedRow = taskRowId(emitted, "bash-1");

  processTable.resolve({ outcome: "stopped" });
  await waitUntil(() => findControlReply(emitted, "stop-1") !== undefined, "the answer to the stop");
  // The call the new connection runs ends as `agy` reports it, which nothing stopped.
  next.emit(commandFailed());
  secondTurn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => resultsOf(emitted) === 2, "the second turn's end");
  await session.finish();

  expect(repliesTo(emitted, "stop-1")).toHaveLength(1);
  expect(findControlReply(emitted, "stop-1")).toMatchObject({ response: { subtype: "success" } });
  expect(endsOf(emitted, resumedRow)).toEqual(["failed"]);
});

test("a command stop answered after the connection was closed is answered once with no task ended for a drawer that is gone", async () => {
  const processTable = Promise.withResolvers<CommandStopResult>();
  const launches: ConnectionLaunches = {
    stopCommand: (): Promise<CommandStopResult> => processTable.promise,
  };
  const turn = Promise.withResolvers<AcpAnswer>();
  const old = openingAgy({ updates: [commandRun()], end: turn.promise }, launches);
  const session = sessionOver([old]);
  const { emitted } = session.harness;

  session.say("Run tests");
  await waitUntil(() => emitted.some((line) => line.subtype === "task_started"), "the call's task");
  session.ask(stopLine("stop-1", taskRowId(emitted, "bash-1")));
  session.ask(stopLine("stop-after", "nothing-here"));
  await waitUntil(() => findControlReply(emitted, "stop-after") !== undefined, "the stop having been read");
  old.closeIncoming();
  turn.resolve({ kind: "ended" });
  await waitUntil(() => resultsOf(emitted) === 1, "the dead turn's end");
  const before = emitted.filter((line) => line.subtype === "task_notification").length;

  processTable.resolve({ outcome: "stopped" });
  await waitUntil(() => findControlReply(emitted, "stop-1") !== undefined, "the answer to the stop");
  await session.finish();

  expect(repliesTo(emitted, "stop-1")).toHaveLength(1);
  expect(findControlReply(emitted, "stop-1")).toMatchObject({ response: { subtype: "success" } });
  expect(emitted.filter((line) => line.subtype === "task_notification")).toHaveLength(before);
});

test("a Stop sent after reconnect reaches the command owner only for the replacement row", async () => {
  const firstTurn = Promise.withResolvers<AcpAnswer>();
  const secondTurn = Promise.withResolvers<AcpAnswer>();
  const asked: CommandStopTarget[] = [];
  const old = openingAgy({ updates: [commandRun()], end: firstTurn.promise });
  const next = openingAgy(
    { updates: [commandRun()], end: secondTurn.promise },
    {
      stopCommand: (target: CommandStopTarget): Promise<CommandStopResult> => {
        asked.push(target);
        return Promise.resolve({ outcome: "stopped" });
      },
    },
  );
  const session = sessionOver([old, next]);
  const { emitted } = session.harness;
  try {
    session.say("Run tests");
    await waitUntil(() => emitted.some((line) => line.subtype === "task_started"));
    const stale = taskRowId(emitted, "bash-1");
    old.closeIncoming();
    firstTurn.resolve({ kind: "ended" });
    await waitUntil(() => resultsOf(emitted) === 1);
    session.say("Run tests again");
    await waitUntil(() => emitted.filter((line) => line.subtype === "task_started").length === 2);
    const fresh = taskRowId(emitted, "bash-1");

    session.ask(stopLine("stale", stale));
    session.ask(stopLine("raw", "bash-1"));
    await waitUntil(() => findControlReply(emitted, "raw") !== undefined);
    expect(findControlReply(emitted, "stale")).toMatchObject({ response: { subtype: "error" } });
    expect(findControlReply(emitted, "raw")).toMatchObject({ response: { subtype: "error" } });
    expect(asked).toEqual([]);

    session.ask(stopLine("fresh", fresh));
    await waitUntil(() => findControlReply(emitted, "fresh") !== undefined);
    expect(findControlReply(emitted, "fresh")).toMatchObject({ response: { subtype: "success" } });
    expect(asked).toEqual([{ taskId: "bash-1", command: "bun test" }]);
    next.emit(commandFailed());
    await waitUntil(() => endsOf(emitted, fresh).length > 0);
    expect(endsOf(emitted, fresh)).toEqual(["stopped"]);
  } finally {
    firstTurn.resolve({ kind: "ended" });
    secondTurn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await session.finish();
  }
});
