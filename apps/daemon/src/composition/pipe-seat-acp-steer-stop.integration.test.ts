import { expect, test } from "bun:test";
import { pipeRecordFact } from "#features/harnesses/pipe-inbox-records.policy.ts";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
} from "../../../pipe/src/acp/_acp-fake.ts";
import type { FakeAgy } from "../../../pipe/src/acp/_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "../../../pipe/src/acp/_acp-fake-stores.ts";
import { createSteerableAgy, promptCalls, readStepOf } from "../../../pipe/src/acp/_acp-steer-scene.ts";
import { waitUntil } from "../../../pipe/src/acp/_acp-wait.ts";
import type { AgentAnswer, JsonRecord, TranscriptStore } from "../../../pipe/src/acp/acp.types.ts";
import { recordField } from "../../../pipe/src/acp/acp-json.policy.ts";
import { runAgyDesktop } from "../../../pipe/src/stream/pipe-agy-desktop.service.ts";
import {
  CLAUDE,
  launcherAsks,
  pipeInboxOf,
  type Rig,
  sessionWrites,
  TICK_MS,
  withRig,
} from "./_pipe-inbox-rig.ts";

/*
 * End to end, the real `seatd-pipe --agy` bridge (`runAgyDesktop`) and the real daemon pipe turn inbox on the shipped
 * Claude profile (`createPipeQueue` + `createPipeSessionBridge` + `default-profiles.json`): a message the seat inbox
 * sends is given to `agy`, and the turn is stopped before `agy` shows that it read it. Given while a turn runs, the
 * message gets no row at all. Given as a turn of its own, it gets its row at once, as one `agy` has not taken in
 * (`origin.inboxIntake`), which the profile's `provisional` rule reads as no intake: the rule a daemon of any version
 * holds. Either way the bridge writes that it is not known whether `agy` read it, the sender is never told the
 * message entered, and is told that its delivery is uncertain.
 */

const TARGET = { childId: "acp-steer-stop", cancelScope: "acp-steer-stop-scope" };
const END: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const STOPPED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
/** What `createSteerableAgy` says as its first turn begins. */
const TURN_REPLY = "Suite started.";
const TURN_UUID = "u-turn-1";
const WORDS = "Steer and check prod";

interface Scene {
  readonly inbox: ReturnType<typeof pipeInboxOf>;
  readonly agy: FakeAgy;
  /** `agy` answers the turn that holds the message as cancelled, having shown no read of the message. */
  stopTurn(): void;
  /** Every record the bridge wrote to the session's transcript, which the daemon reads from its file. */
  readonly written: readonly JsonRecord[];
}

/** When the seat inbox sends its message, and what row the bridge then writes for it before `agy` reads it. */
interface Sent {
  readonly when: string;
  /** Whether the session's first turn is still running when the message is sent. */
  readonly isTurnOpen: boolean;
  /** How many prompts `agy` has been given once it holds the message. */
  readonly prompts: number;
  /** Who the message's row says wrote it, before `agy` shows a read of it; nothing when it has no row yet. */
  readonly row: JsonRecord | undefined;
}

function recordOf(line: string): JsonRecord {
  const record = parsedRecord(line);
  if (record === undefined) {
    throw new Error("the line is not a JSON record");
  }
  return record;
}

/** The seat's launcher: each line the daemon hands it goes to the bridge, and it asks for the next. */
function startRelayPump(rig: Rig, stdin: ReturnType<typeof createLineStream>): () => void {
  let isStopped = false;
  const step = async (written?: string): Promise<void> => {
    if (isStopped) {
      return;
    }
    const taken = await launcherAsks(rig, { ...TARGET, ...(written !== undefined && { written }) });
    if (isStopped || !taken.ok || taken.value === undefined) {
      return;
    }
    stdin.push(recordOf(taken.value.line));
    await step(taken.value.id);
  };
  void step().catch((error: unknown) => {
    reportError(error);
  });
  return (): void => {
    isStopped = true;
  };
}

/**
 * A Desktop session and the seat's inbox. `agy` has shown it read the first turn's prompt, and holds that turn open
 * or has ended it, as `sent` says; it holds every later prompt until the turn is stopped.
 */
async function withSession(sent: Sent, check: (scene: Scene) => Promise<void>): Promise<void> {
  await withRig(async (rig) => {
    const firstPrompt = Promise.withResolvers<AgentAnswer>();
    const laterPrompt = Promise.withResolvers<AgentAnswer>();
    const agy = createSteerableAgy(firstPrompt, () => laterPrompt.promise);
    const wakeup = createFakeWakeupWatch();
    const stdin = createLineStream();
    const harness = createSessionHarness({
      argv: [`--session-id=${rig.sessionId}`],
      agy,
      wakeupWatch: wakeup.port,
    });
    const written: JsonRecord[] = [];
    const openTranscript = (): TranscriptStore => ({
      readExisting: (): Promise<undefined> => Promise.resolve(undefined),
      appendLine: (line: string): Promise<void> => {
        written.push(recordOf(line));
        sessionWrites(rig, recordOf(line));
        return Promise.resolve();
      },
    });
    const running = runAgyDesktop({ ...harness.deps, openTranscript }, stdin.iterable);
    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    stdin.push({ type: "user", uuid: TURN_UUID, message: { role: "user", content: "Run the long job" } });
    await waitUntil(() => harness.emitted.some((line) => JSON.stringify(line).includes(TURN_REPLY)));
    // `agy` shows its reads, so a message given to it counts as taken only once a read of it is seen.
    wakeup.emit(readStepOf(agy, 1));
    if (!sent.isTurnOpen) {
      firstPrompt.resolve(END);
      await waitUntil(() => harness.emitted.some((line) => line.type === "result"), "the first turn's end");
    }
    const inbox = pipeInboxOf(rig, () => crypto.randomUUID());
    const stopRelay = startRelayPump(rig, stdin);
    rig.again.next.clock.advance(TICK_MS);
    const stopTurn = (): void => {
      firstPrompt.resolve(STOPPED);
      laterPrompt.resolve(STOPPED);
    };
    try {
      await check({ inbox, agy, stopTurn, written });
    } finally {
      stopRelay();
      stopTurn();
      stdin.end();
      await running;
      inbox.queue.seatEnded("done");
      await inbox.settle();
    }
  });
}

/** Why the bridge said a message left its queue, each time it did. */
function removalsOf(written: readonly JsonRecord[]): readonly unknown[] {
  return written
    .filter((record) => record.type === "queue-operation" && record.operation === "remove")
    .map((record) => record.reason);
}

/** What the shipped Claude profile's rules read in a record of the session's transcript. */
function factOf(record: JsonRecord | undefined): ReturnType<typeof pipeRecordFact> {
  const records = CLAUDE.pipeInbox?.records;
  if (records === undefined) {
    throw new Error("the Claude profile reads no pipe inbox records");
  }
  return pipeRecordFact(record, records);
}

/** The row the bridge wrote for the seat inbox's message, if it wrote one. */
function rowOf(written: readonly JsonRecord[]): JsonRecord | undefined {
  return written.find((record) => record.type === "user" && JSON.stringify(record.message).includes(WORDS));
}

/** The person's own, as Claude Code records a message that came through the SDK, with the inbox's note. */
const OWN_UNREAD: JsonRecord = {
  promptSource: "sdk",
  origin: { kind: "human", seatdInbox: true, inboxIntake: "pending" },
};

const SENT: readonly Sent[] = [
  { when: "while a turn runs", isTurnOpen: true, prompts: 2, row: undefined },
  { when: "as a turn of its own", isTurnOpen: false, prompts: 2, row: OWN_UNREAD },
];

/** Who the row says wrote it: the marks `OWN_UNREAD` names, as the row has them. */
function authorOf(row: JsonRecord | undefined): JsonRecord | undefined {
  if (row === undefined) {
    return undefined;
  }
  const origin = recordField(row, "origin");
  return {
    promptSource: row.promptSource,
    origin: { kind: origin?.kind, seatdInbox: origin?.seatdInbox, inboxIntake: origin?.inboxIntake },
  };
}

/** The message is sent, `agy` holds it, and the turn is stopped before `agy` shows a read of it. */
async function stoppedUnread(sent: Sent, scene: Scene): Promise<ReturnType<typeof listenerOf>> {
  const { inbox, agy, written } = scene;
  const caller = listenerOf();
  inbox.queue.receive(message("m1", WORDS, "app"), caller);
  await waitUntil(() => promptCalls(agy).length === sent.prompts, `the message given to agy ${sent.when}`);
  await waitUntil(() => (rowOf(written) === undefined) === (sent.row === undefined), `its row ${sent.when}`);
  scene.stopTurn();
  await waitUntil(() => removalsOf(written).length > 0, "what the bridge says became of the message");
  await inbox.settle();
  await inbox.tick();
  await inbox.tick();
  return caller;
}

test("an inbox message given to agy in a turn that is stopped before agy reads it is never reported entered: a row it has is no intake under the shipped rules, and its sender is told the delivery is uncertain", async () => {
  for (const sent of SENT) {
    await withSession(sent, async (scene) => {
      const caller = await stoppedUnread(sent, scene);
      const { written } = scene;
      const row = rowOf(written);
      expect(authorOf(row)).toEqual(sent.row);
      // Under the shipped rules a row it has says nothing of the message.
      expect(factOf(row)).toBeUndefined();
      // A typed turn's row says its turn began, under the same rules.
      expect(factOf(written.find((record) => record.uuid === TURN_UUID))).toEqual({
        kind: "started",
        uuid: TURN_UUID,
      });
      expect(removalsOf(written)).toEqual(["inbox_unconfirmed"]);
      // So the daemon never reports the message entered: its sender hears that it is not known whether it got in.
      const receipts = caller.receiptsOf("m1");
      expect(receipts.filter((receipt) => receipt === "entered" || receipt === "settled")).toEqual([]);
      expect(caller.heard.at(-1)).toMatchObject({
        id: "m1",
        receipt: "uncertain",
        reason: "write-unconfirmed",
      });
      expect(promptCalls(scene.agy)).toHaveLength(sent.prompts);
    });
  }
});
