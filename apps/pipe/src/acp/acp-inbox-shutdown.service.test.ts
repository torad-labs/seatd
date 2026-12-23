import { expect, test } from "bun:test";
import {
  AGY_HELLO,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  parsedRecord,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { countedWakeup } from "./_acp-interaction-edges.ts";
import { END_TURN } from "./_acp-interaction-scene.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, WakeupTranscriptStep } from "./acp.types.ts";
import type { InputFact } from "./acp-interaction.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

const OPENER = "5eed0000-0000-4000-8000-0000000000a1";
const STEER = "5eed0000-0000-4000-8000-0000000000b2";
const WITH_USAGE: AcpAnswer = {
  kind: "result",
  result: { stopReason: "end_turn", usage: { inputTokens: 1 } },
};
const READ_WINDOW_MS = 100;
const REJECTED: AcpAnswer = { kind: "refused", code: -32_602, message: "Invalid params" };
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
  readonly opener: PromiseWithResolvers<AcpAnswer>;
  readonly steer: PromiseWithResolvers<AcpAnswer>;
  readonly shutdown: PromiseWithResolvers<void>;
  join(): Promise<void>;
  statuses(uuid: string): readonly string[];
  removals(uuid: string): readonly unknown[];
  close(): Promise<void>;
}

function inboxAgent(opener: Promise<AcpAnswer>, steer: Promise<AcpAnswer>): InboxTurn["agy"] {
  let isFirst = true;
  return createFakeAgy((method) => {
    if (method === "initialize") {
      return { kind: "result", result: AGY_HELLO };
    }
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    if (isFirst) {
      isFirst = false;
      return opener;
    }
    return steer;
  });
}

async function inboxTurn(readSettleMs?: number): Promise<InboxTurn> {
  const opener = Promise.withResolvers<AcpAnswer>();
  const steer = Promise.withResolvers<AcpAnswer>();
  const shutdown = Promise.withResolvers<void>();
  const agy = inboxAgent(opener.promise, steer.promise);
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
    opener,
    steer,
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
  scene.opener.resolve(WITH_USAGE);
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
    scene.opener.resolve(END_TURN);
    scene.agy.closeIncoming();
    await scene.close();
    expect(scene.removals(OPENER)).toEqual(["inbox_entered"]);
    expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "entered"]);
    expect(scene.outcomes).toEqual(["lost"]);
  },
);

test("the interaction includes a failed steer's matching read after the first poll of a finish with usage", async () => {
  const scene = await inboxTurn(READ_WINDOW_MS);
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  await scene.join();
  const before = scene.looks();
  scene.steer.resolve({ kind: "refused", code: -32_603, message: "Internal error" });
  await scene.steer.promise;
  scene.opener.resolve(WITH_USAGE);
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
  scene.opener.resolve(END_TURN);
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_unconfirmed"]);
});

test("EOF before the next transcript poll does not lose the cancelled planner step", async () => {
  const scene = await inboxTurn();
  scene.wakeup.write(CANCELLED_STEP);
  scene.opener.resolve(END_TURN);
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
  scene.opener.resolve(END_TURN);
  scene.steer.resolve(END_TURN);
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_entered"]);
  expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "entered"]);
  expect(scene.removals(STEER)).toEqual(["inbox_unconfirmed"]);
  expect(scene.statuses(STEER)).toEqual(["admitted", "dispatched", "uncertain"]);
});

test("an opener handoff is not a receipt when the remaining steer fails during shutdown", async () => {
  const scene = await inboxTurn();
  await scene.join();
  scene.opener.resolve(END_TURN);
  await scene.opener.promise;
  scene.wakeup.write(CANCELLED_STEP);
  scene.steer.resolve({ kind: "refused", code: -32_603, message: "Internal error" });
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_unconfirmed"]);
  expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "uncertain"]);
  expect(scene.removals(STEER)).toEqual(["inbox_unconfirmed"]);
  expect(scene.statuses(STEER)).toEqual(["admitted", "dispatched", "uncertain"]);
});

test("a shutdown finish cannot absorb a failed steer still waiting for its read", async () => {
  const scene = await inboxTurn();
  scene.wakeup.emit(readStepOf(scene.agy, 1));
  await scene.join();
  scene.steer.resolve({ kind: "refused", code: -32_603, message: "Internal error" });
  await scene.steer.promise;
  scene.wakeup.emit(CANCELLED_STEP);
  scene.opener.resolve(END_TURN);
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_entered"]);
  expect(scene.removals(STEER)).toEqual(["inbox_unconfirmed"]);
  expect(scene.statuses(STEER)).toEqual(["admitted", "dispatched", "uncertain"]);
});

for (const { isRead, removal, status } of [
  { isRead: false, removal: "inbox_unconfirmed", status: "uncertain" },
  { isRead: true, removal: "absorbed_mid_turn", status: "absorbed" },
]) {
  test(`a failed inbox steer needs its own read despite a normal opener finish (read: ${isRead})`, async () => {
    const scene = await inboxTurn();
    scene.wakeup.emit(readStepOf(scene.agy, 1));
    await scene.join();
    scene.steer.resolve({ kind: "refused", code: -32_603, message: "Internal error" });
    await scene.steer.promise;
    if (isRead) {
      scene.wakeup.write(readStepOf(scene.agy, 2));
    }
    scene.opener.resolve(END_TURN);
    await scene.close();
    expect(scene.removals(STEER)).toEqual([removal]);
    expect(scene.statuses(STEER)).toEqual(["admitted", "dispatched", status]);
  });
}

test("an opener refusal does not hide shutdown evidence for the outstanding inbox steer", async () => {
  const scene = await inboxTurn();
  await scene.join();
  scene.opener.resolve(REJECTED);
  scene.wakeup.emit(CANCELLED_STEP);
  scene.steer.resolve(END_TURN);
  scene.agy.closeIncoming();
  await scene.close();
  expect(scene.removals(OPENER)).toEqual(["inbox_rejected"]);
  expect(scene.removals(STEER)).toEqual(["inbox_unconfirmed"]);
});

test("a launcher that closes before a killed agy's last records are seen leaves the inbox opener unconfirmed", async () => {
  const scene = await inboxTurn();
  const release = scene.wakeup.holdLooks();
  const before = scene.looks();
  scene.opener.resolve(END_TURN);
  await waitUntil(() => scene.looks() > before, "the turn's last look");
  scene.shutdown.resolve();
  await scene.close();
  scene.wakeup.write(CANCELLED_STEP);
  release();
  await waitUntil(() => scene.removals(OPENER).length > 0, "the opener settled");
  expect(scene.removals(OPENER)).toEqual(["inbox_unconfirmed"]);
});

test("launcher shutdown cannot replace the inbox opener's definitive refusal with uncertainty", async () => {
  const scene = await inboxTurn();
  await scene.join();
  scene.opener.resolve(REJECTED);
  await scene.opener.promise;
  scene.shutdown.resolve();
  await scene.close();
  scene.steer.resolve({ kind: "ended" });
  expect(scene.removals(OPENER)).toEqual(["inbox_rejected"]);
  expect(scene.statuses(OPENER)).toEqual(["admitted", "dispatched", "dropped"]);
});
