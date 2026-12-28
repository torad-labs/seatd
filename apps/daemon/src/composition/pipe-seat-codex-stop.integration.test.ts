import { expect, test } from "bun:test";
import { pipeRecordFact } from "#features/harnesses/pipe-inbox-records.policy.ts";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { controlLine, findControlReply } from "../../../pipe/src/acp/_acp-fake.ts";
import { waitUntil } from "../../../pipe/src/acp/_acp-wait.ts";
import type { JsonRecord } from "../../../pipe/src/acp/acp.types.ts";
import {
  callsOf,
  closeWorld,
  inputOf,
  openStartWorld,
  pressStop,
  resultsOf,
} from "../../../pipe/src/codex/_codex-turn-start-world.ts";
import { CLAUDE, pipeInboxOf, sessionWrites, TICK_MS, withRig } from "./_pipe-inbox-rig.ts";
import { recordOf, startRelayPump } from "./_pipe-launcher-relay.ts";

/*
 * End to end, the real `seatd-pipe --codex` bridge (`runCodexSession`) and the real daemon pipe turn inbox on the
 * shipped Claude profile (`createPipeQueue` + `createPipeSessionBridge` + `default-profiles.json`): a message the seat
 * inbox sends opens a turn, and the person stops it before Codex says the turn started. Codex is given a message's
 * words in the request that asks for its turn, and the bridge writes the message's row as it asks, with no note that
 * its intake is pending. The shipped `started` rule reads any user row as the message's turn begun, so the sender is
 * told the message entered, and is never told its delivery is uncertain. That is what Codex does today, pinned here
 * as it is: unlike `agy`, which takes a message in only at a read its transcript shows
 * (`pipe-seat-acp-steer-stop.integration.test.ts`), Codex has the words once it has the request.
 */

const TARGET = { childId: "codex-stop", cancelScope: "codex-stop-scope" };
const WORDS = "Check prod when you are done";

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

test("an inbox message whose turn is stopped before Codex says it started was given to Codex with its row written, so its sender is told it entered and never that its delivery is uncertain", async () => {
  await withRig(async (rig) => {
    const written: JsonRecord[] = [];
    // Codex names the turn at once and says `turn/started` only when the test has it say so.
    const world = openStartWorld({
      isAnswerHeld: false,
      onInterrupt: "stops",
      sessionId: rig.sessionId,
      onRecord: (line: string): void => {
        written.push(recordOf(line));
        sessionWrites(rig, recordOf(line));
      },
    });
    world.stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(world.emitted, "init-1") !== undefined, "initialize answered");
    const inbox = pipeInboxOf(rig, () => crypto.randomUUID());
    const stopRelay = startRelayPump(rig, TARGET, world.stdin);
    rig.again.next.clock.advance(TICK_MS);
    const caller = listenerOf();
    try {
      inbox.queue.receive(message("m1", WORDS, "app"), caller);
      await waitUntil(() => callsOf(world, "turn/start").length === 1, "the message given to Codex");
      await waitUntil(() => rowOf(written) !== undefined, "the message's row");
      // The Stop is owed to a turn Codex has named and not started; it reaches Codex once Codex says it started.
      await pressStop(world, "stop-1");
      world.codex.startTurn("turn-1");
      await waitUntil(() => resultsOf(world).length === 1, "the stopped turn's result");
      await inbox.settle();
      await inbox.tick();
      await inbox.tick();

      const row = rowOf(written);
      expect(inputOf(world, 1)).toContain(WORDS);
      expect(resultsOf(world).map((frame) => frame.stop_reason)).toEqual(["cancelled"]);
      // Under the shipped rules the row says the message's turn began.
      expect<unknown>(factOf(row)).toEqual({ kind: "started", uuid: row?.uuid });
      const receipts = caller.receiptsOf("m1");
      expect(receipts).toContain("entered");
      expect(receipts).not.toContain("uncertain");
    } finally {
      stopRelay();
      await closeWorld(world);
      inbox.queue.seatEnded("done");
      await inbox.settle();
    }
  });
});
