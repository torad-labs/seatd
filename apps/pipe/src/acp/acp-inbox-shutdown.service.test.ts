import { expect, test } from "bun:test";
import {
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  parsedRecord,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { END_TURN } from "./_acp-interaction-scene.ts";
import { promptCalls, readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, WakeupTranscriptStep } from "./acp.types.ts";
import type { InputFact } from "./acp-interaction.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

const OPENER = "5eed0000-0000-4000-8000-0000000000a1";
const STEER = "5eed0000-0000-4000-8000-0000000000b2";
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
  readonly wakeup: ReturnType<typeof createFakeWakeupWatch>;
  readonly opener: PromiseWithResolvers<AcpAnswer>;
  readonly steer: PromiseWithResolvers<AcpAnswer>;
  readonly shutdown: PromiseWithResolvers<void>;
  join(): Promise<void>;
  statuses(uuid: string): readonly string[];
  removals(uuid: string): readonly unknown[];
  close(): Promise<void>;
}

async function inboxTurn(): Promise<InboxTurn> {
  const opener = Promise.withResolvers<AcpAnswer>();
  const steer = Promise.withResolvers<AcpAnswer>();
  const shutdown = Promise.withResolvers<void>();
  let isFirst = true;
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    if (isFirst) {
      isFirst = false;
      return opener.promise;
    }
    return steer.promise;
  });
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({ argv: [], agy, wakeupWatch: wakeup.port });
  const stdin = createLineStream();
  const inputs: InputFact[] = [];
  const running = runAcpSession(
    {
      ...harness.deps,
      canSteerTurns: true,
      observeInteraction: (fact: SessionFact): void => {
        if (fact.kind === "input") {
          inputs.push(fact);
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
