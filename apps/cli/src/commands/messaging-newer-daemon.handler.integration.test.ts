import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  ACTUATED_RESULT,
  REFUSED_EXIT,
  reasonOf,
  runDeliveryStatus,
  runSend,
  runSendWait,
  SLOW_TEST_TIMEOUT_MS,
  UNSETTLED_EXIT,
  withDaemon,
} from "./_messaging-run-fixtures.ts";
import { MESSAGE_ID } from "./_stand-in-messaging-daemon.ts";

/**
 * The messaging commands against a daemon newer than this build, one that answers with a state, a last check or
 * a refusal code no build here knows, and a field it does not read (19-contracts.md section 3.3). Each command
 * prints the value as unknown, never fails on it, and exits as it would for the nearest case it does know.
 */

/** What `sendMessage` exits with when the message was accepted, and what `deliveryStatus` exits with when it read a row. */
const OK_EXIT = 0;

const ACCEPTED_IN_A_NEW_STATE: JsonValue = {
  ok: true,
  result: { messageId: MESSAGE_ID, state: "parked", slot: 3 },
};

/** An outbox row in a state and with a last check no build knows, and a field it adds. */
const ROW_IN_A_NEW_STATE: JsonValue = {
  ok: true,
  result: { ...ACTUATED_RESULT, state: "cancelled", lastCheck: "looked fine", cancelledBy: "host" },
};

describe("a message the daemon accepts in a state this build does not know", () => {
  test("is printed as unknown and exits 0, as an accepted message in the state a fresh one has does", async () => {
    const run = await withDaemon({ reaction: "answer", acceptedAnswer: ACCEPTED_IN_A_NEW_STATE }, (daemon) =>
      runSend({ daemon, isJson: false, text: { kind: "words", text: "hello builder" }, isWait: false }),
    );

    expect(run.code).toBe(OK_EXIT);
    expect(run.out).toContain(`  message  ${MESSAGE_ID}`);
    expect(run.out).toContain("  state    unknown");
    expect(run.err).toEqual([]);
  });

  test("is unknown under --json too, and the one line is an ok result", async () => {
    const run = await withDaemon({ reaction: "answer", acceptedAnswer: ACCEPTED_IN_A_NEW_STATE }, (daemon) =>
      runSend({ daemon, isJson: true, text: { kind: "words", text: "hello builder" }, isWait: false }),
    );

    expect(run.code).toBe(OK_EXIT);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      { ok: true, command: "sendMessage", result: { messageId: MESSAGE_ID, state: "unknown" } },
    ]);
  });
});

describe("deliveryStatus on a row in a state this build does not know", () => {
  test("prints the state and the last check as unknown, the rest of the row as it is, and exits 0 as it does for every row", async () => {
    const run = await withDaemon({ reaction: "answer", statusAnswer: ROW_IN_A_NEW_STATE }, (daemon) =>
      runDeliveryStatus(daemon, false),
    );

    expect(run.code).toBe(OK_EXIT);
    expect(run.out.some((line) => line.startsWith("  ▶ unknown "))).toBe(true);
    expect(run.out).toContain("  last check  unknown");
    expect(run.out).toContain("  attempts    1");
    expect(run.err).toEqual([]);
  });

  test("is unknown under --json, and the field it does not read is left aside", async () => {
    const run = await withDaemon({ reaction: "answer", statusAnswer: ROW_IN_A_NEW_STATE }, (daemon) =>
      runDeliveryStatus(daemon, true),
    );

    expect(run.code).toBe(OK_EXIT);
    const reply: JsonObject = JSON.parse(run.out[0] ?? "null");
    expect(reply).toMatchObject({
      ok: true,
      command: "deliveryStatus",
      result: { messageId: MESSAGE_ID, state: "unknown", lastCheck: "unknown", attempts: 1 },
    });
    expect(JSON.stringify(reply)).not.toContain("cancelledBy");
  });
});

describe("sendMessage --wait on a state this build does not know", () => {
  test(
    "keeps waiting as it does for a row still moving, and when the daemon stops answering exits 5 with the state as unknown",
    async () => {
      const run = await runSendWait(
        { reaction: "answer-once-then-hang-up", statusAnswer: ROW_IN_A_NEW_STATE },
        true,
      );

      expect(run.code).toBe(UNSETTLED_EXIT);
      const reply: JsonObject = JSON.parse(run.out[0] ?? "null");
      expect(reply).toMatchObject({
        ok: false,
        command: "sendMessage",
        error: "DELIVERY_UNSETTLED",
        result: { messageId: MESSAGE_ID, state: "unknown" },
      });
      expect(reasonOf(reply)).toContain(`message ${MESSAGE_ID} was unknown`);
      expect(reasonOf(reply)).toContain("do not send it again");
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

describe("a refusal whose code this build does not know", () => {
  test("exits 4 as any refusal that is not a missing seat does, names the code as unknown, and keeps the reason and the accepted message", async () => {
    const refused: JsonValue = { ok: false, error: "RATE_LIMITED", reason: "slow down", retryAfterMs: 500 };
    const run = await runSendWait({ reaction: "answer", statusAnswer: refused }, true);

    expect(run.code).toBe(REFUSED_EXIT);
    const reply: JsonObject = JSON.parse(run.out[0] ?? "null");
    expect(reply).toMatchObject({
      ok: false,
      command: "sendMessage",
      error: "unknown",
      result: { messageId: MESSAGE_ID, state: "queued" },
    });
    expect(reasonOf(reply)).toStartWith("slow down");
  });

  test("is told to a person on stderr in the words of any refusal, with the code as unknown", async () => {
    const refused: JsonValue = { ok: false, error: "RATE_LIMITED", reason: "slow down" };
    const run = await withDaemon({ reaction: "answer", statusAnswer: refused }, (daemon) =>
      runDeliveryStatus(daemon, false),
    );

    expect(run.code).toBe(REFUSED_EXIT);
    expect(run.out).toEqual([]);
    expect(run.err).toEqual(["✗ seatd delivery-status: unknown: slow down", "  unknown · exit 4"]);
  });
});
