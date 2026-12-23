import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import {
  ACTUATED_ROW,
  REFUSED_EXIT,
  reasonOf,
  runSend,
  runSendWait,
  SLOW_TEST_TIMEOUT_MS,
  UNSETTLED_EXIT,
  withDaemon,
} from "./_messaging-run-fixtures.ts";
import { MESSAGE_ID } from "./_stand-in-messaging-daemon.ts";

const WAITING_FOR_VERDICT = `message ${MESSAGE_ID} accepted (queued) for builder-a; waiting for its verdict`;

/** A refusal after the queued line: the cross line with what happened, then its code and exit code. */
const REFUSAL_LINES = 3;

/**
 * `sendMessage --wait` against a real client over a real unix socket. Only the daemon is a stand-in, a few
 * lines that answer the handshake and the one verb the scenario needs, so the connection that drops is a
 * connection the client actually held.
 */

test("a new daemon receives a conditional delivery read after the opening row", async () => {
  const run = await runSendWait({ reaction: "watch", statusAnswer: ACTUATED_ROW }, true);
  expect(run.code).toBe(0);
  expect(run.out.join(" ")).toContain("confirmed");
});

describe("sendMessage delivery choice", () => {
  test("a terminal choice makes it from the command handler to the daemon", async () => {
    const run = await withDaemon({ reaction: "answer" }, async (daemon) => {
      const result = await runSend({
        daemon,
        isJson: false,
        text: { kind: "words", text: "the user's turn" },
        isWait: false,
        delivery: "terminal",
      });
      expect(daemon.sendMessageArgs).toEqual([
        { seat: "builder-a", text: "the user's turn", delivery: "terminal" },
      ]);
      return result;
    });

    expect(run.code).toBe(0);
  });
});

describe("sendMessage --wait when the connection drops after the daemon accepted the message", () => {
  test("losing the connection before the first status preserves the queued receipt and recovery advice", async () => {
    await withDaemon({ reaction: "hang-up" }, async (daemon) => {
      const request = { daemon, isWait: true, text: { kind: "words", text: "hello builder" } } as const;
      const run = await runSend({ ...request, isJson: true });
      expect(run.code).toBe(REFUSED_EXIT);
      expect(run.err).toHaveLength(1);
      expect(run.err[0]).toContain(WAITING_FOR_VERDICT);
      expect(run.out).toHaveLength(1);
      const reply: JsonObject = JSON.parse(run.out[0] ?? "null");
      expect(reply).toMatchObject({
        ok: false,
        command: "sendMessage",
        error: "UNREACHABLE",
        result: { messageId: MESSAGE_ID, state: "queued" },
      });
      const reason = reasonOf(reply);
      expect(reason).toContain(`message ${MESSAGE_ID} was already queued`);
      expect(reason).toContain("do not send it again");
      expect(reason).toContain(`seatd deliveryStatus ${MESSAGE_ID}`);
      const human = await runSend({ ...request, isJson: false });
      expect(human).toEqual({
        code: REFUSED_EXIT,
        out: [],
        err: [
          ...run.err,
          `✗ seatd sendMessage: cannot reach the daemon: ${reason}`,
          `  UNREACHABLE · exit ${REFUSED_EXIT}`,
        ],
      });
    });
  });

  test("a daemon that refuses the status read after accepting is told apart from one that never accepted", async () => {
    const refused: JsonValue = {
      ok: false,
      error: "PRINCIPAL_DENIED",
      reason: "attach: principal may only address its own seat",
    };
    const run = await runSendWait({ reaction: "answer", statusAnswer: refused }, true);

    expect(run.code).toBe(REFUSED_EXIT);
    const reply: JsonObject = JSON.parse(run.out[0] ?? "null");
    expect(reply).toMatchObject({
      ok: false,
      error: "PRINCIPAL_DENIED",
      result: { messageId: MESSAGE_ID, state: "queued" },
    });
    expect(reasonOf(reply)).toStartWith("attach: principal may only address its own seat");
    expect(reasonOf(reply)).toContain(MESSAGE_ID);
  });
});

test(
  "loss after a status read reports the last row, not the receipt, and exit 5 in either view",
  async () => {
    const loss = { reaction: "answer-once-then-hang-up", statusAnswer: ACTUATED_ROW } as const;
    const run = await runSendWait(loss, true);
    expect(run.code).toBe(UNSETTLED_EXIT);
    expect(run.out).toHaveLength(1);
    const reply: JsonObject = JSON.parse(run.out[0] ?? "null");
    expect(reply).toMatchObject({
      ok: false,
      command: "sendMessage",
      error: "DELIVERY_UNSETTLED",
      result: { messageId: MESSAGE_ID, state: "actuated" },
    });
    const reason = reasonOf(reply);
    expect(reason).toContain(`message ${MESSAGE_ID} was actuated`);
    expect(reason).toContain("do not send it again");
    expect(reason).toContain(`seatd deliveryStatus ${MESSAGE_ID}`);
    const human = await runSendWait(loss, false);
    expect(human.code).toBe(run.code);
    expect(human.out).toEqual([]);
    expect(human.err).toHaveLength(REFUSAL_LINES);
    expect(human.err[0]).toContain(WAITING_FOR_VERDICT);
    expect(human.err[1]).toContain(reason);
    expect(human.err[2]).toBe(`  DELIVERY_UNSETTLED · exit ${UNSETTLED_EXIT}`);
  },
  SLOW_TEST_TIMEOUT_MS,
);

describe("a message with nothing in it", () => {
  const blanks = ["", "   ", "\n"];

  test("is a bad invocation, exit 2, whether the blank is the words or standard input, and nothing is sent", async () => {
    const refusals = blanks.map((blank) =>
      withDaemon({ reaction: "answer" }, async (daemon) => {
        const fromWords = await runSend({
          daemon,
          isJson: false,
          text: { kind: "words", text: blank },
          isWait: false,
        });
        const fromStdin = await runSend({
          daemon,
          isJson: false,
          text: { kind: "stdin", isExplicit: true },
          isWait: false,
          stdin: blank,
        });

        expect(fromWords.code).toBe(2);
        expect(fromStdin.code).toBe(2);
        expect(fromWords.err).toEqual(fromStdin.err);
        expect(fromWords.err).toEqual([
          "✗ seatd sendMessage: bad invocation: the message is empty",
          "  USAGE · exit 2",
        ]);
        const structured = await runSend({
          daemon,
          isJson: true,
          text: { kind: "words", text: blank },
          isWait: false,
        });
        expect(structured.code).toBe(fromWords.code);
        expect(structured.out.map((line) => JSON.parse(line))).toEqual([
          { ok: false, command: "sendMessage", error: "USAGE", reason: "the message is empty" },
        ]);
        expect(daemon.verbs).not.toContain("sendMessage");
      }),
    );
    await Promise.all(refusals);
  });
});
