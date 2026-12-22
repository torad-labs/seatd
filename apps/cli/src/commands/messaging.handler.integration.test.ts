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
  test("the id is printed before the wait starts, and the failure still names it", async () => {
    const run = await runSendWait({ reaction: "hang-up" }, false);

    expect(run.code).toBe(REFUSED_EXIT);
    expect(run.out).toEqual([]);
    // The id before the wait, then the refusal: a cross line with what happened, and its code and exit.
    expect(run.err).toHaveLength(REFUSAL_LINES);
    expect(run.err[0]).toContain(MESSAGE_ID);
    expect(run.err[0]).toContain("queued");
    const failure = run.err[1] ?? "";
    expect(failure).toStartWith("✗ seatd sendMessage: cannot reach the daemon");
    expect(run.err[2]).toBe(`  UNREACHABLE · exit ${REFUSED_EXIT}`);
    expect(failure).toContain("cannot reach the daemon");
    expect(failure).toContain(MESSAGE_ID);
    expect(failure).toContain("do not send it again");
    expect(failure).toContain(`seatd deliveryStatus ${MESSAGE_ID}`);
  });

  test("under --json the one line on stdout is a failure that carries the accepted message", async () => {
    const run = await runSendWait({ reaction: "hang-up" }, true);

    expect(run.code).toBe(REFUSED_EXIT);
    expect(run.out).toHaveLength(1);
    const reply: JsonObject = JSON.parse(run.out[0] ?? "null");
    expect(reply).toMatchObject({
      ok: false,
      command: "sendMessage",
      error: "UNREACHABLE",
      result: { messageId: MESSAGE_ID, state: "queued" },
    });
    expect(reasonOf(reply)).toContain(MESSAGE_ID);
    // The id also went to stderr before the wait began, apart from the result.
    expect(run.err).toHaveLength(1);
    expect(run.err[0]).toContain(MESSAGE_ID);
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

describe("sendMessage --wait when the connection drops after the wait has read the row", () => {
  test(
    "exits 5 with the last row it read, not 4 with the receipt",
    async () => {
      const run = await runSendWait(
        { reaction: "answer-once-then-hang-up", statusAnswer: ACTUATED_ROW },
        true,
      );

      expect(run.code).toBe(UNSETTLED_EXIT);
      expect(run.out).toHaveLength(1);
      const reply: JsonObject = JSON.parse(run.out[0] ?? "null");
      expect(reply).toMatchObject({
        ok: false,
        command: "sendMessage",
        error: "DELIVERY_UNSETTLED",
        result: { messageId: MESSAGE_ID, state: "actuated" },
      });
      expect(reasonOf(reply)).toContain("actuated");
      expect(reasonOf(reply)).toContain("do not send it again");
      expect(reasonOf(reply)).toContain(`seatd deliveryStatus ${MESSAGE_ID}`);
    },
    SLOW_TEST_TIMEOUT_MS,
  );

  test(
    "says so to a person on stderr, with the id already printed before the wait",
    async () => {
      const run = await runSendWait(
        { reaction: "answer-once-then-hang-up", statusAnswer: ACTUATED_ROW },
        false,
      );

      expect(run.code).toBe(UNSETTLED_EXIT);
      expect(run.out).toEqual([]);
      expect(run.err).toHaveLength(REFUSAL_LINES);
      expect(run.err[0]).toContain(MESSAGE_ID);
      expect(run.err[1]).toContain(`message ${MESSAGE_ID} was actuated`);
      expect(run.err[2]).toBe(`  DELIVERY_UNSETTLED · exit ${UNSETTLED_EXIT}`);
      expect(run.err[1]).toContain("do not send it again");
    },
    SLOW_TEST_TIMEOUT_MS,
  );
});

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
        expect(daemon.verbs).not.toContain("sendMessage");
      }),
    );
    await Promise.all(refusals);
  });

  test("under --json is the same USAGE refusal", async () => {
    const run = await withDaemon({ reaction: "answer" }, (daemon) =>
      runSend({ daemon, isJson: true, text: { kind: "words", text: "  " }, isWait: false }),
    );

    expect(run.code).toBe(2);
    expect(run.out.map((line) => JSON.parse(line))).toEqual([
      { ok: false, command: "sendMessage", error: "USAGE", reason: "the message is empty" },
    ]);
  });
});
