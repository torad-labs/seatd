import { expect, test } from "bun:test";
import type { InboxMessageAnswer } from "@seatd/protocol/inbox";
import type { TranscriptAsk, TranscriptEvidence } from "#adapters/transcripts/seat-reader.types.ts";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { activityOf } from "#features/status/status-activity.policy.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  CLAUDE,
  MESSAGE_UUID,
  pipeInboxOf,
  sessionWrites,
  TICK_MS,
  WORDS,
  withRig,
} from "./_pipe-inbox-rig.ts";
import { episodeStartOf, SEAT } from "./_pipe-seat-world.ts";
import { createSeatProcessReader, createStatusActivityBridge } from "./fleet-bridges.ts";
import { sessionResolveSeatsOf } from "./session-resolve-bridge.ts";

/*
 * A Claude Desktop session that was busy when the daemon restarted (32-pipe-seats.md section 4, 34-seat-inbox.md
 * section 14), read as the daemon reads it once the session's launcher has registered it again: the record Claude Code
 * keeps of its process and the session's transcript were written before the restart, as they were for
 * assistant-dev-claude-pipe on November 21, 2026, whose launch resumed a session Claude Code then left for a new one.
 * The seat service, its episodes, the seat process the lookups date their evidence by, the transcript lookup, status's
 * read and the pipe inbox are the daemon's own; the files are on disk, and the clock is the world's.
 */

test("a busy session whose record and transcript predate the restart reads working once it is registered again", async () => {
  await withRig(async (rig) => {
    const { next } = rig.again;
    const read = createStatusActivityBridge({
      screens: next.screens,
      clock: next.clock,
      harnessOf: () => CLAUDE,
      transcripts: {
        transcript: (seat: SeatName, ask: TranscriptAsk): Promise<TranscriptEvidence> =>
          Promise.resolve(rig.reading.transcript(seat, ask)),
      },
      startedAtOf: (seat: SeatName): number | undefined =>
        createSeatProcessReader({ seats: next.seats, episodes: next.episodes })(seat)?.startedAtMs,
    });
    expect(sessionResolveSeatsOf({ seats: next.seats, sessions: undefined }).live()[0]?.run).toBe(
      episodeStartOf(next, rig.again.spawned),
    );
    expect(rig.transcripts.locate(SEAT)).toEqual({ path: rig.livePath });
    expect(activityOf(false, await read.read(SEAT)).state).toBe("working");
  });
});

test("a message the session queues mid-turn is held, then entered and settled when a turn of its own takes it", async () => {
  await withRig(async (rig) => {
    const { inputs } = rig.again.next.seats.pipes;
    const inbox = pipeInboxOf(rig);
    const caller = listenerOf();
    rig.again.next.clock.advance(TICK_MS);
    // The launcher is asking, as one that carries input always is.
    const asking = inputs.take(SEAT, { token: rig.token, written: undefined });
    inbox.queue.receive(message("m1", WORDS, "app"), caller);
    const taken = await asking;
    if (!taken.ok || taken.value === undefined) {
      throw new Error("the launcher was handed no line");
    }
    void inputs.take(SEAT, { token: rig.token, written: taken.value.id }).catch((error: unknown) => {
      reportError(error);
    });
    await inbox.settle();
    // Claude Code queues it while the turn runs, writing an enqueue that names no message, and its own turn begins
    // on it when that turn ends.
    sessionWrites(rig, { type: "queue-operation", operation: "enqueue" });
    await inbox.tick();
    await inbox.tick();
    sessionWrites(rig, { type: "queue-operation", operation: "dequeue" });
    sessionWrites(rig, { type: "user", uuid: MESSAGE_UUID, message: { role: "user", content: WORDS } });
    await inbox.tick();
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
    const entered: InboxMessageAnswer = { id: "m1", receipt: "entered", seatWasIdle: false };
    expect(caller.heard).toContainEqual(entered);
  });
});
