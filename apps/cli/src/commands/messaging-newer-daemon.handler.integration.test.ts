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

test("a newer daemon's receipt and status preserve the same id and report unknown values in both views", async () => {
  await withDaemon(
    {
      reaction: "answer",
      acceptedAnswer: ACCEPTED_IN_A_NEW_STATE,
      statusAnswer: ROW_IN_A_NEW_STATE,
    },
    async (daemon) => {
      const message = { daemon, isWait: false, text: { kind: "words", text: "hello builder" } } as const;
      const queued = await runSend({ ...message, isJson: false });
      expect(queued).toEqual({
        code: OK_EXIT,
        err: [],
        out: [
          "✓ accepted a message for builder-a; not delivered yet",
          `  message  ${MESSAGE_ID}`,
          "  state    unknown",
          `  verdict  seatd delivery-status ${MESSAGE_ID}`,
        ],
      });
      const receipt = await runSend({ ...message, isJson: true });
      expect(receipt.code).toBe(queued.code);
      expect(receipt.out.map((line) => JSON.parse(line))).toEqual([
        { ok: true, command: "sendMessage", result: { messageId: MESSAGE_ID, state: "unknown" } },
      ]);

      const status = await runDeliveryStatus(daemon, true);
      expect(status.code).toBe(OK_EXIT);
      expect(status.out.map((line) => JSON.parse(line))).toEqual([
        {
          ok: true,
          command: "deliveryStatus",
          result: { ...ACTUATED_RESULT, state: "unknown", lastCheck: "unknown" },
        },
      ]);
      const human = await runDeliveryStatus(daemon, false);
      expect(human.code).toBe(status.code);
      expect(human.err).toEqual([]);
      expect(human.out[0]).toBe(`message ${MESSAGE_ID}`);
      expect(human.out.some((line) => line.startsWith("  ▶ unknown "))).toBe(true);
      expect(human.out).toContain("  last check  unknown");
      expect(human.out).toContain("  attempts    1");
    },
  );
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

test("an unknown refusal preserves the reason and, only after acceptance, the receipt", async () => {
  const statusAnswer: JsonValue = {
    ok: false,
    error: "RATE_LIMITED",
    reason: "slow down",
    retryAfterMs: 500,
  };
  await withDaemon({ reaction: "answer", statusAnswer }, async (daemon) => {
    const direct = await runDeliveryStatus(daemon, false);
    expect(direct).toEqual({
      code: REFUSED_EXIT,
      out: [],
      err: ["✗ seatd deliveryStatus: unknown: slow down", "  unknown · exit 4"],
    });
    const waited = await runSend({
      daemon,
      isJson: true,
      text: { kind: "words", text: "hello builder" },
      isWait: true,
    });
    expect(waited.code).toBe(direct.code);
    expect(waited.out).toHaveLength(1);
    const reply: JsonObject = JSON.parse(waited.out[0] ?? "null");
    expect(reply).toMatchObject({
      ok: false,
      error: "unknown",
      result: { messageId: MESSAGE_ID, state: "queued" },
    });
    expect(reasonOf(reply)).toStartWith("slow down");
    expect(reasonOf(reply)).toContain(`seatd deliveryStatus ${MESSAGE_ID}`);
  });
});
