import { describe, expect, test } from "bun:test";
import {
  childHasRead,
  endsPromptly,
  incomingEndsPromptly,
  nextIncoming,
  notification,
  readNotifications,
  seqOf,
  settled,
} from "./_jsonrpc-channel-waits.ts";
import type { JsonRpcChild } from "./_jsonrpc-child.ts";
import type { CodexAnswer, CodexRpc } from "./codex/codex-connection.types.ts";

/*
 * What every JSON-RPC stdio channel of seatd-pipe promises the session above it, stated once and run against each:
 * ACP's and Codex's. Only the transport's lifecycle is held here, never a protocol's dialect: how a request, a
 * notification and the incoming stream live through a slow reader, a broken pipe, the child's exit, a close and a
 * flood. Each world runs the channel's real code over a child faked at the pipe.
 */

/** A request's timeout when the case is not about timeouts: long enough never to fire. */
const NO_TIMEOUT_MS = 60_000;
/** A request's timeout when the case is. */
const SHORT_TIMEOUT_MS = 30;
/** How long a slow reader is left unread, and how long after its exit is reported the child's last reply comes. */
const PAUSE_MS = 20;
/** Together longer than a channel reads on after a refused write or an exit, and each well short of it. */
const LATE_EXIT_MS = 170;
const LATE_REPLY_MS = 100;
/** The frames written while the reader is slow: two requests and a notification between them. */
const SLOW_FRAMES = 3;
const FLOOD = 1000;
const UNREAD_FLOOD = 10_000;

interface ChannelWorld {
  readonly connection: Omit<CodexRpc, "exited">;
  readonly child: JsonRpcChild;
}

type OpenChannel = (options: { readonly requestTimeoutMs: number }) => ChannelWorld;

const ENDED: CodexAnswer = { kind: "ended" };

function sequence(length: number): number[] {
  return Array.from({ length }, (_, seq) => seq);
}

function opened(open: OpenChannel): ChannelWorld {
  return open({ requestTimeoutMs: NO_TIMEOUT_MS });
}

function writeTests(open: OpenChannel): void {
  test("a slow reader drains requests in order and delivers whole replies even across a split frame", async () => {
    const { connection, child } = opened(open);
    child.readSlowly();
    const first = connection.request("first/ask", { n: 1 });
    connection.notify("between/tell", {});
    const second = connection.request("second/ask", { n: 2 });
    await Bun.sleep(PAUSE_MS);
    expect(child.received()).toEqual([]);

    child.drain();
    await childHasRead(child, SLOW_FRAMES);
    expect(child.received().map((frame) => frame.method)).toEqual([
      "first/ask",
      "between/tell",
      "second/ask",
    ]);
    const frames = [notification(1), { jsonrpc: "2.0", id: child.idOf("second/ask"), result: { n: 2 } }];
    const text = frames.map((frame) => `${JSON.stringify(frame)}\n`).join("");
    const cut = Math.floor(text.length / 2);
    child.printText(text.slice(0, cut));
    child.printText(text.slice(cut));
    child.answer("first/ask", { n: 1 });
    expect(await settled(first, "first/ask")).toEqual({ kind: "result", result: { n: 1 } });
    expect(await settled(second, "second/ask")).toEqual({ kind: "result", result: { n: 2 } });
    expect(seqOf((await nextIncoming(connection)).value)).toBe(1);
    connection.close();
  });

  test("a write to a child that closed its stdin ends that request and every other, and nothing after hangs", async () => {
    const { connection, child } = opened(open);
    const earlier = connection.request("earlier/ask", {});
    await childHasRead(child, 1);
    const waitingIncoming = incomingEndsPromptly(connection);
    child.closeStdin();

    expect(await endsPromptly(connection.request("refused/ask", {}), "refused/ask")).toEqual(ENDED);
    expect(await endsPromptly(earlier, "earlier/ask")).toEqual(ENDED);
    expect((await waitingIncoming).done).toBe(true);
    expect(await endsPromptly(connection.request("later/ask", {}), "later/ask")).toEqual(ENDED);
    connection.close();
  });
}

function heldWriteAndExitTests(open: OpenChannel): void {
  test("a flush a slow reader holds fails when the child closes its stdin, ending its request", async () => {
    const { connection, child } = opened(open);
    child.readSlowly();
    const held = connection.request("held/ask", {});
    await Bun.sleep(PAUSE_MS);
    child.closeStdin();
    expect(await endsPromptly(held, "held/ask")).toEqual(ENDED);
    expect((await incomingEndsPromptly(connection)).done).toBe(true);
    connection.close();
  });

  test("a child that exits ends its outstanding request, and a reply it printed first still arrives", async () => {
    const { connection, child } = opened(open);
    const answered = connection.request("answered/ask", {});
    const unanswered = connection.request("unanswered/ask", {});
    await childHasRead(child, 2);
    child.answer("answered/ask", { done: true });
    child.exit({ isStdoutHeldOpen: false });

    expect(await settled(answered, "answered/ask")).toEqual({ kind: "result", result: { done: true } });
    expect(await endsPromptly(unanswered, "unanswered/ask")).toEqual(ENDED);
    expect((await incomingEndsPromptly(connection)).done).toBe(true);
    expect(connection.notify("after/tell", {})).toBe(false);
    expect(await endsPromptly(connection.request("after/ask", {}), "after/ask")).toEqual(ENDED);
    connection.close();
  });
}

function exitTests(open: OpenChannel): void {
  test("a final reply can arrive after stdin fails or the child exits, but outstanding work still ends", async () => {
    for (const event of [
      "exit then EOF",
      "exit with stdout open",
      "closed stdin",
      "exit after closed stdin",
    ]) {
      const { connection, child } = opened(open);
      const answer = connection.request("final/ask", {});
      const pending = connection.request("orphaned/ask", {});
      await childHasRead(child, 2);
      const waitingIncoming = incomingEndsPromptly(connection);
      if (event === "closed stdin" || event === "exit after closed stdin") {
        child.closeStdin();
        connection.notify("late/tell", {});
      }
      // The combined delay exceeds one grace: exit must restart it.
      let delay = PAUSE_MS;
      if (event === "exit after closed stdin") {
        await Bun.sleep(LATE_EXIT_MS);
        delay = LATE_REPLY_MS;
      }
      if (event !== "closed stdin") {
        child.exit({ isStdoutHeldOpen: true });
      }
      await Bun.sleep(delay);
      child.answer("final/ask", { last: true });
      if (event === "exit then EOF") {
        child.stop();
      }
      expect(await settled(answer, "final/ask"), event).toEqual({ kind: "result", result: { last: true } });
      expect(await endsPromptly(pending, "orphaned/ask"), event).toEqual(ENDED);
      expect((await waitingIncoming).done, event).toBe(true);
      connection.close();
    }
  });
}

function closeTests(open: OpenChannel): void {
  test("closing ends a pending request and the incoming stream at once, stops the child, and refuses what follows", async () => {
    const { connection, child } = opened(open);
    const pending = connection.request("pending/ask", {});
    const waitingIncoming = incomingEndsPromptly(connection);
    connection.close();
    connection.close();

    expect(await endsPromptly(pending, "pending/ask")).toEqual(ENDED);
    expect((await waitingIncoming).done).toBe(true);
    expect(child.isStopped()).toBe(true);
    expect(connection.notify("after/tell", {})).toBe(false);
    expect(await endsPromptly(connection.request("after/ask", {}), "after/ask")).toEqual(ENDED);
  });

  test("a request left unanswered past its timeout ends and stops the child", async () => {
    const { connection, child } = open({ requestTimeoutMs: SHORT_TIMEOUT_MS });
    expect(await endsPromptly(connection.request("wedged/ask", {}), "wedged/ask")).toEqual(ENDED);
    expect(child.isStopped()).toBe(true);
    connection.close();
  });
}

function replyTests(open: OpenChannel): void {
  // JSON-RPC forbids a reply carrying both; both channels take its error, so a malformed reply is never a success.
  test("out-of-order replies reach their own caller; primitive results succeed and errors take precedence", async () => {
    const { connection, child } = opened(open);
    const primitive = [null, 1, true, "ok"];
    const parallel = 5;
    const objects = sequence(parallel).map((index) => ({ method: `ask/${index}` }));
    const asks = primitive.map((_, index) => `value/${index}`);
    const methods = [...asks, ...objects.map(({ method }) => method), "missing/ask", "both/ask"];
    const answers = methods.map((method) => settled(connection.request(method, {}), method));
    await childHasRead(child, methods.length);
    const error = { code: -32_601, message: "missing method" };
    child.print({
      jsonrpc: "2.0",
      id: child.idOf("both/ask"),
      result: {},
      error: { code: -1, message: "both" },
    });
    child.print({ jsonrpc: "2.0", id: child.idOf("missing/ask"), error });
    for (const result of objects.toReversed()) {
      child.answer(result.method, result);
    }
    for (const [index, value] of [...primitive.entries()].toReversed()) {
      child.answer(`value/${index}`, value);
    }
    expect(await Promise.all(answers)).toEqual([
      ...primitive.map((): CodexAnswer => ({ kind: "result", result: {} })),
      ...objects.map((result): CodexAnswer => ({ kind: "result", result })),
      { kind: "refused", ...error },
      { kind: "refused", code: -1, message: "both" },
    ]);
    connection.close();
  });
}

function floodTests(open: OpenChannel): void {
  test("notification floods stay ordered and never block a reply, even when the reader stops", async () => {
    const { connection, child } = opened(open);
    const answer = connection.request("waiting/ask", {});
    await childHasRead(child, 1);
    const reading = readNotifications(connection, FLOOD);
    for (const seq of sequence(FLOOD)) {
      child.print(notification(seq));
    }
    child.answer("waiting/ask", { after: FLOOD });
    expect(await settled(answer, "waiting/ask")).toEqual({ kind: "result", result: { after: FLOOD } });
    expect(await reading).toEqual(sequence(FLOOD));

    // Stop reading: even a much larger backlog must not block the next reply or be dropped at EOF.
    const behind = connection.request("behind/ask", {});
    await childHasRead(child, 2);
    for (const seq of sequence(UNREAD_FLOOD)) {
      child.print(notification(seq));
    }
    child.answer("behind/ask", { kept: true });
    expect(await settled(behind, "behind/ask")).toEqual({ kind: "result", result: { kept: true } });
    child.exit({ isStdoutHeldOpen: false });
    expect(await readNotifications(connection, UNREAD_FLOOD + 1)).toEqual(sequence(UNREAD_FLOOD));
    connection.close();
  });
}

/** Registers the contract's cases for one channel; each case opens a fresh channel over a fresh child with `open`. */
export function jsonRpcChannelContract(name: string, open: OpenChannel): void {
  describe(`JSON-RPC channel: ${name}`, () => {
    writeTests(open);
    heldWriteAndExitTests(open);
    exitTests(open);
    closeTests(open);
    replyTests(open);
    floodTests(open);
  });
}
