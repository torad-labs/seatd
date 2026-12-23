import { expect, test } from "bun:test";
import { createLineStream, createSessionHarness, parsedRecord } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { countedWakeup } from "./_acp-interaction-edges.ts";
import { END_TURN } from "./_acp-interaction-scene.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, WakeupTranscriptStep } from "./acp.types.ts";
import type { InputFact } from "./acp-interaction.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

const OPENER = "5eed0000-0000-4000-8000-0000000000a1";
const STEER = "5eed0000-0000-4000-8000-0000000000b2";
const WITH_USAGE: AgentAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 1 } },
};
const READ_WINDOW_MS = 100;
const FAILED: AgentAnswer = { kind: "refused", message: "Internal error" };
const CANCELLED_STEP: WakeupTranscriptStep = {
  kind: "planner",
  isCancelled: true,
  thinking: "Working",
  content: "",
  toolCalls: [],
  usage: undefined,
};

interface InboxTurn {
  readonly agy: ReturnType<typeof createFakeAgy>;
  readonly wakeup: ReturnType<typeof countedWakeup>["wakeup"];
  readonly outcomes: readonly string[];
  looks(): number;
  /** The one turn both messages are in, ended as `agy` ends it. */
  readonly turn: PromiseWithResolvers<AgentAnswer>;
  readonly shutdown: PromiseWithResolvers<void>;
  join(): Promise<void>;
  statuses(uuid: string): readonly string[];
  removals(uuid: string): readonly unknown[];
  close(): Promise<void>;
}

function inboxAgent(turn: Promise<AgentAnswer>): InboxTurn["agy"] {
  return createFakeAgy((method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return turn;
    }
    return { kind: "result", result: {} };
  });
}

async function inboxTurn(readSettleMs?: number): Promise<InboxTurn> {
  const turn = Promise.withResolvers<AgentAnswer>();
  const shutdown = Promise.withResolvers<void>();
  const agy = inboxAgent(turn.promise);
  const { wakeup, looks } = countedWakeup();
  const outcomes: string[] = [];
  const harness = createSessionHarness({ argv: [], agy, wakeupWatch: wakeup.port });
  const stdin = createLineStream();
  const inputs: InputFact[] = [];
  const running = runAcpSession(
    {
      ...harness.deps,
      canSteerTurns: true,
      ...(readSettleMs !== undefined && { readSettleMs }),
      observeInteraction: (fact: SessionFact): void => {
        if (fact.kind === "input") {
          inputs.push(fact);
        } else if (fact.kind === "turn" && fact.status === "ended") {
          outcomes.push(fact.outcome);
        }
      },
    },
    stdin.iterable,
    { shutdown: shutdown.promise },
  );
  const send = (uuid: string): void =>
    stdin.push({ type: "user", uuid, seatdInbox: true, message: { role: "user", content: uuid } });
  send(OPENER);
  await waitUntil(() => promptCalls(agy).length === 1, "the inbox opener");
  return {
    agy,
    wakeup,
    looks,
    outcomes,
    turn,
    shutdown,
    join: async (): Promise<void> => {
      send(STEER);
      await waitUntil(() => promptCalls(agy).length === 2, "the inbox steer");
    },
    statuses: (uuid: string): readonly string[] =>
      inputs.filter((fact) => fact.input === uuid).map((fact) => fact.status),
    removals: (uuid: string): readonly unknown[] =>
      harness.transcriptLines
        .map((line) => parsedRecord(line))
        .filter(
          (row) => row?.type === "queue-operation" && row.operation === "remove" && row.commandUuid === uuid,
        )
        .map((row) => row?.reason),
    close: async (): Promise<void> => {
      stdin.end();
      await running;
    },
  };
}

test("a positional read does not erase the opener from a genuine final acknowledgment", async () => {
  const scene = await inboxTurn();
  scene.wakeup.emit({ kind: "user_input", content: "another prompt" });
  scene.turn.resolve(WITH_USAGE);
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_entered"]);
  expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "entered"]);
  expect(scene.outcomes).toEqual(["succeeded"]);
});

test.each(["emit", "write"] as const)(
  "a read at shutdown (%s) confirms the opener but cannot make the lost turn succeed",
  async (delivery) => {
    const scene = await inboxTurn();
    scene.wakeup[delivery](readStepOf(scene.agy, 1));
    scene.wakeup.write(CANCELLED_STEP);
    scene.turn.resolve(END_TURN);
    scene.agy.closeIncoming();
    await scene.close();
    expect(scene.removals(OPENER)).toEqual(["inbox_entered"]);
    expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "entered"]);
    expect(scene.outcomes).toEqual(["lost"]);
  },
);

test("the read of a message given in a turn that failed counts though it shows only after the first poll at the turn's end", async () => {
  const scene = await inboxTurn(READ_WINDOW_MS);
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  await scene.join();
  const before = scene.looks();
  scene.turn.resolve(FAILED);
  await waitUntil(() => scene.looks() > before, "the end-of-turn poll");
  scene.wakeup.emit(readStepOf(scene.agy, 2));
  await scene.close();
  expect(scene.removals(STEER)).toEqual(["absorbed_mid_turn"]);
  expect(scene.statuses(STEER)).toEqual(["admitted", "dispatched", "absorbed"]);
});

test("an unmatched transcript input cannot turn a shutdown end_turn into an inbox receipt", async () => {
  const scene = await inboxTurn();
  scene.wakeup.emit({ kind: "user_input", content: "words from another prompt" });
  scene.wakeup.emit(CANCELLED_STEP);
  scene.turn.resolve(END_TURN);
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_unconfirmed"]);
});

test("EOF before the next transcript poll does not lose the cancelled planner step", async () => {
  const scene = await inboxTurn();
  scene.wakeup.write(CANCELLED_STEP);
  scene.turn.resolve(END_TURN);
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_unconfirmed"]);
  expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "uncertain"]);
});

test("the last transcript poll preserves a matching read even on a cancelled shutdown", async () => {
  const scene = await inboxTurn();
  await scene.join();
  scene.wakeup.write(readStepOf(scene.agy, 1));
  scene.wakeup.write(CANCELLED_STEP);
  scene.turn.resolve(END_TURN);
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_entered"]);
  expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "entered"]);
  expect(scene.removals(STEER)).toEqual(["inbox_unconfirmed"]);
  expect(scene.statuses(STEER)).toEqual(["admitted", "dispatched", "uncertain"]);
});

test("a turn that fails as agy shuts down leaves both messages it had not read uncertain", async () => {
  const scene = await inboxTurn();
  await scene.join();
  scene.wakeup.write(CANCELLED_STEP);
  scene.turn.resolve(FAILED);
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_unconfirmed"]);
  expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "uncertain"]);
  expect(scene.removals(STEER)).toEqual(["inbox_unconfirmed"]);
  expect(scene.statuses(STEER)).toEqual(["admitted", "dispatched", "uncertain"]);
});

for (const { isRead, removal, status } of [
  { isRead: false, removal: "inbox_unconfirmed", status: "uncertain" },
  { isRead: true, removal: "absorbed_mid_turn", status: "absorbed" },
]) {
  test(`a message given in a turn that failed needs its own read, whatever agy read before it (read: ${isRead})`, async () => {
    const scene = await inboxTurn();
    scene.wakeup.emit(readStepOf(scene.agy, 1));
    await scene.join();
    if (isRead) {
      scene.wakeup.write(readStepOf(scene.agy, 2));
    }
    scene.turn.resolve(FAILED);
    await scene.close();
    expect(scene.removals(STEER)).toEqual([removal]);
    expect(scene.statuses(STEER)).toEqual(["admitted", "dispatched", status]);
  });
}
