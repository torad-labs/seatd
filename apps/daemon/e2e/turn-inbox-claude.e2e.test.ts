import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createCleanups } from "./_cleanups.ts";
import { connectInbox } from "./_inbox-socket.ts";
import {
  clearBox,
  type Rig,
  screenOf,
  startRig,
  startSeat,
  typeAtDesk,
  until,
  untilHeard,
  untilTurnHolds,
  untilWorking,
  userTurns,
} from "./_real-claude-rig.ts";

/*
 * The turn inbox against a real Claude Code (ti-real-claude). It is not part of the suite
 * and runs only on a machine its operator names in TURN_INBOX_ALLOWED_HOSTS, through
 * scripts/turn-inbox-real-claude.sh, which sets TURN_INBOX_REAL_CLAUDE=1 and refuses anywhere else. Without that
 * variable it registers nothing, and the script treats a run in which none of its tests passed as a failure, so
 * a skip is never a green. It starts a candidate daemon from this tree on /tmp/seatd-turn-inbox, launches Claude Code
 * (haiku, plan mode) in a folder Claude Code already trusts, talks to each seat only through its inbox socket, asserts
 * on the answers and on the screen, reads the transcript only to assert, and stops every seat and the daemon after.
 */

const SECONDS = 120;
const TURN_SECONDS = 180;
const PER_TEST_MS = 240_000;
const LONG_TURN = "Write a numbered list of 40 short facts about rivers, one fact per line, then stop.";
const LINES = 30;
const LINE_WIDTH = 99;
const LABEL_WIDTH = 9;

/** A 3,000-character message of many lines, each line different and whole words. */
function longMessage(): string {
  const lines = Array.from(
    { length: LINES },
    (_, index) =>
      `part ${index + 1}: ${"river "
        .repeat(LINE_WIDTH)
        .slice(0, LINE_WIDTH - LABEL_WIDTH)
        .trim()}`,
  );
  return `Reply with only the word OK. Do not use any tool. The rest is filler to ignore:\n${lines.join("\n")}`;
}

let rig: Rig | undefined;
const isOptedIn = Bun.env.TURN_INBOX_REAL_CLAUDE === "1";

function current(): Rig {
  if (rig === undefined) {
    throw new Error("the rig did not start");
  }
  return rig;
}

function midTurn(): void {
  test(
    "mid-turn: a message sent while the session works is accepted, entered (taken into the running turn or run right after it)",
    async () => {
      const seat = await startSeat(current(), "midturn");
      const socket = await connectInbox(seat.inbox);
      socket.send({ id: "first", text: LONG_TURN });
      await untilHeard(socket, { id: "first", receipt: "entered", seconds: SECONDS });
      await untilWorking(current(), seat.seat, { seconds: SECONDS });

      socket.send({ id: "second", text: "After the list, reply with only the word PINEAPPLE." });
      const entered = await untilHeard(socket, { id: "second", receipt: "entered", seconds: SECONDS });

      expect(socket.receiptsOf("second").slice(0, 2)).toEqual(["accepted", "entering"]);
      expect(entered.seatWasIdle).toBe(false);
      await untilTurnHolds(current(), "PINEAPPLE", TURN_SECONDS);
    },
    PER_TEST_MS,
  );
}

function longMessageEntered(): void {
  test(
    "long and multi-line: a 3,000-character message of many lines reaches the session as typed words",
    async () => {
      const seat = await startSeat(current(), "long");
      const socket = await connectInbox(seat.inbox);
      const text = longMessage();

      socket.send({ id: "long", text });
      await untilHeard(socket, { id: "long", receipt: "entered", seconds: SECONDS });

      const turns = await until(
        async () => {
          const all = await userTurns(current().workDir);
          return all.find((turn) => turn.includes("part 30:"));
        },
        { seconds: TURN_SECONDS, what: "the long message among the session's turns" },
      );
      expect(turns).not.toContain("<pasted_content");
      expect(turns).not.toContain("[Pasted text");
      for (let line = 1; line <= LINES; line += 1) {
        expect(turns).toContain(`part ${line}:`);
      }
    },
    PER_TEST_MS,
  );
}

function draftHeld(): void {
  test(
    "draft: a message is held draft-in-box with the draft intact, and goes once the box is cleared",
    async () => {
      const seat = await startSeat(current(), "draft");
      const draft = "my own half-written thought";
      await typeAtDesk(current(), seat.seat, draft);
      const socket = await connectInbox(seat.inbox);

      socket.send({ id: "held", text: "Reply with only the word DRAFTED." });
      const held = await untilHeard(socket, { id: "held", receipt: "held", seconds: SECONDS });

      expect(held.reason).toBe("draft-in-box");
      expect(await screenOf(current().daemon.host, seat.seat)).toContain(draft);
      await clearBox(current(), seat.seat, draft.length);
      await untilHeard(socket, { id: "held", receipt: "entered", seconds: SECONDS });
    },
    PER_TEST_MS,
  );
}

function droppedConnection(): void {
  test(
    "dropped connection: status on a new connection replays and follows to entered",
    async () => {
      const seat = await startSeat(current(), "dropped");
      const first = await connectInbox(seat.inbox);
      first.send({ id: "kept", text: "Reply with only the word KEPT." });
      await untilHeard(first, { id: "kept", receipt: "accepted", seconds: SECONDS });
      first.close();

      const second = await connectInbox(seat.inbox);
      second.send({ status: "kept" });
      await untilHeard(second, { id: "kept", receipt: "entered", seconds: SECONDS });

      expect(second.receiptsOf("kept")[0]).toBe("accepted");
    },
    PER_TEST_MS,
  );
}

function returnedMessage(): void {
  test(
    "returned: Up while the turn runs brings a queued message back, which is answered returned and holds the next one; cancelling erases nothing",
    async () => {
      const seat = await startSeat(current(), "returned");
      const socket = await connectInbox(seat.inbox);
      socket.send({ id: "busy", text: LONG_TURN });
      await untilHeard(socket, { id: "busy", receipt: "entered", seconds: SECONDS });
      socket.send({ id: "queued", text: "QUEUED-BEHIND-THE-LIST" });
      await untilHeard(socket, { id: "queued", receipt: "entered", seconds: SECONDS });

      await typeAtDesk(current(), seat.seat, "\u001b[A");
      await untilHeard(socket, { id: "queued", receipt: "returned", seconds: SECONDS });
      socket.send({ id: "later", text: "Reply with only the word LATER." });
      const held = await untilHeard(socket, { id: "later", receipt: "held", seconds: SECONDS });
      socket.send({ cancel: "queued" });
      await untilHeard(socket, { id: "queued", receipt: "cancelled", seconds: SECONDS });

      expect(held.reason).toBe("returned-in-box");
      expect(await screenOf(current().daemon.host, seat.seat)).toContain("QUEUED-BEHIND-THE-LIST");
      await clearBox(current(), seat.seat, "QUEUED-BEHIND-THE-LIST".length);
      await untilHeard(socket, { id: "later", receipt: "entered", seconds: SECONDS });
    },
    PER_TEST_MS,
  );
}

function cancelStopNow(): void {
  test(
    "cancel, stop and now: a held message cancelled types nothing, stop ends the turn, now on a held one is refused",
    async () => {
      const seat = await startSeat(current(), "actions");
      const socket = await connectInbox(seat.inbox);
      await typeAtDesk(current(), seat.seat, "x");
      socket.send({ id: "held", text: "Reply with only the word NEVER." });
      await untilHeard(socket, { id: "held", receipt: "held", seconds: SECONDS });
      socket.send({ cancel: "held" });
      await untilHeard(socket, { id: "held", receipt: "cancelled", seconds: SECONDS });
      expect(await screenOf(current().daemon.host, seat.seat)).not.toContain("NEVER");
      await clearBox(current(), seat.seat, 1);

      socket.send({ id: "long", text: LONG_TURN });
      await untilHeard(socket, { id: "long", receipt: "entered", seconds: SECONDS });
      await untilWorking(current(), seat.seat, { seconds: SECONDS });
      socket.send({ stop: true });
      await until(() => socket.heard().find((answer) => answer.stop === true), {
        seconds: SECONDS,
        what: "stop's answer",
      });
      expect(socket.heard().find((answer) => answer.stop === true)).toMatchObject({ receipt: "done" });
      await untilWorking(current(), seat.seat, { isNot: true, seconds: SECONDS });

      socket.send({ id: "again", text: LONG_TURN });
      await untilHeard(socket, { id: "again", receipt: "entered", seconds: SECONDS });
      await typeAtDesk(current(), seat.seat, "y");
      socket.send({ id: "urgent", text: "Reply with only the word URGENT." });
      await untilHeard(socket, { id: "urgent", receipt: "held", seconds: SECONDS });
      socket.send({ now: "urgent" });
      await until(() => socket.heard().find((answer) => answer.now === "urgent"), {
        seconds: SECONDS,
        what: "now's answer",
      });
      // A held message is refused with its hold, and nothing is armed: once the box is clear it goes as it would.
      expect(socket.heard().find((answer) => answer.now === "urgent")).toMatchObject({
        receipt: "refused",
        reason: "draft-in-box",
      });
      await clearBox(current(), seat.seat, 1);
      await untilHeard(socket, { id: "urgent", receipt: "entered", seconds: SECONDS });
    },
    PER_TEST_MS,
  );
}

/** Registers the six scenarios and the rig around them. Only called when the wrapper opted in. */
function registerLiveSuite(): void {
  const cleanups = createCleanups();
  beforeAll(async () => {
    rig = await startRig(cleanups);
  });
  afterAll(cleanups.runAll);
  describe("a real Claude Code through its inbox socket", () => {
    midTurn();
    longMessageEntered();
    draftHeld();
    droppedConnection();
    returnedMessage();
    cancelStopNow();
  });
}

// Registers nothing unless opted in (not even skips: the suite's gate rejects every skipped test).
if (isOptedIn) {
  registerLiveSuite();
}
