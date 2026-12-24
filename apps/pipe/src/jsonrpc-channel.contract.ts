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
const CONCURRENT = 5;
/** The frames written while the reader is slow: two requests and a notification between them. */
const SLOW_FRAMES = 3;
const FLOOD = 1000;
const UNREAD_FLOOD = 10_000;

interface ChannelWorld {
  readonly connection: CodexRpc;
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
  test("a request a slow reader has not read waits, and is answered once the reader drains", async () => {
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
    child.answer("second/ask", { n: 2 });
    child.answer("first/ask", { n: 1 });
    expect(await settled(first, "first/ask")).toEqual({ kind: "result", result: { n: 1 } });
    expect(await settled(second, "second/ask")).toEqual({ kind: "result", result: { n: 2 } });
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

  test("a child that exits while something it started holds its stdout open still ends what is outstanding", async () => {
    const { connection, child } = opened(open);
    const pending = connection.request("orphaned/ask", {});
    await childHasRead(child, 1);
    const waitingIncoming = incomingEndsPromptly(connection);
    child.exit({ isStdoutHeldOpen: true });

    expect(await endsPromptly(pending, "orphaned/ask")).toEqual(ENDED);
    expect((await waitingIncoming).done).toBe(true);
    connection.close();
  });
}

function exitTests(open: OpenChannel): void {
  test("a final reply read just after the child's exit is reported still reaches its caller", async () => {
    const { connection, child } = opened(open);
    const answer = connection.request("final/ask", {});
    await childHasRead(child, 1);
    child.exit({ isStdoutHeldOpen: true });
    await Bun.sleep(PAUSE_MS);
    child.answer("final/ask", { last: true });
    child.stop();
    expect(await settled(answer, "final/ask")).toEqual({ kind: "result", result: { last: true } });
    connection.close();
  });

  test("a write refused by a child that closed its stdin cuts off nothing the child still says", async () => {
    const { connection, child } = opened(open);
    const answer = connection.request("final/ask", {});
    await childHasRead(child, 1);
    child.closeStdin();
    connection.notify("late/tell", {});
    await Bun.sleep(PAUSE_MS);
    child.answer("final/ask", { last: true });
    expect(await settled(answer, "final/ask")).toEqual({ kind: "result", result: { last: true } });
    connection.close();
  });

  test("a child that exits a while after it refused a write has as long for its last reply as any other", async () => {
    const { connection, child } = opened(open);
    const answer = connection.request("final/ask", {});
    await childHasRead(child, 1);
    child.closeStdin();
    connection.notify("late/tell", {});
    await Bun.sleep(LATE_EXIT_MS);
    child.exit({ isStdoutHeldOpen: true });
    await Bun.sleep(LATE_REPLY_MS);
    child.answer("final/ask", { last: true });
    expect(await settled(answer, "final/ask")).toEqual({ kind: "result", result: { last: true } });
    connection.close();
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
  test("concurrent requests answered out of order each reach their own caller", async () => {
    const { connection, child } = opened(open);
    const methods = sequence(CONCURRENT).map((index) => `ask/${index}`);
    const answers = methods.map((method) => settled(connection.request(method, {}), method));
    await childHasRead(child, CONCURRENT);
    for (const method of methods.toReversed()) {
      child.answer(method, { method });
    }
    expect(await Promise.all(answers)).toEqual(
      methods.map((method) => ({ kind: "result", result: { method } })),
    );
    connection.close();
  });

  test("frames split across reads, or sharing one, are each delivered whole", async () => {
    const { connection, child } = opened(open);
    const answer = connection.request("split/ask", {});
    await childHasRead(child, 1);
    const frames = [
      notification(1),
      { jsonrpc: "2.0", id: child.idOf("split/ask"), result: { whole: true } },
    ];
    const text = frames.map((frame) => `${JSON.stringify(frame)}\n`).join("");
    const cut = Math.floor(text.length / 2);
    child.printText(text.slice(0, cut));
    child.printText(text.slice(cut));
    expect(await settled(answer, "split/ask")).toEqual({ kind: "result", result: { whole: true } });
    expect(seqOf((await nextIncoming(connection)).value)).toBe(1);
    connection.close();
  });

  // JSON-RPC forbids a reply carrying both; both channels take its error, so a malformed reply is never a success.
  test("a reply whose result is null or not an object is a success, and one that also carries an error is not", async () => {
    const { connection, child } = opened(open);
    const methods = ["null/ask", "number/ask", "object/ask", "both/ask"];
    const answers = methods.map((method) => settled(connection.request(method, {}), method));
    await childHasRead(child, methods.length);
    child.answer("null/ask", null);
    child.answer("number/ask", 1);
    child.answer("object/ask", { shape: "object" });
    child.print({
      jsonrpc: "2.0",
      id: child.idOf("both/ask"),
      result: {},
      error: { code: -1, message: "both" },
    });
    expect(await Promise.all(answers)).toEqual([
      { kind: "result", result: {} },
      { kind: "result", result: {} },
      { kind: "result", result: { shape: "object" } },
      { kind: "refused", code: -1, message: "both" },
    ]);
    connection.close();
  });
}

function floodTests(open: OpenChannel): void {
  test("a flood of notifications while a request waits all arrive in order, and the reply still arrives", async () => {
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
    connection.close();
  });

  // The incoming queue has no bound and pushes nothing back to the child: what nobody reads is held, all of it, in
  // memory, for as long as nobody reads it. This case pins that, so a bound or back-pressure added later is a decision
  // this suite is changed for, not an accident.
  test("notifications nobody reads are all kept, in order, and never delay a reply", async () => {
    const { connection, child } = opened(open);
    const answer = connection.request("behind/ask", {});
    await childHasRead(child, 1);
    for (const seq of sequence(UNREAD_FLOOD)) {
      child.print(notification(seq));
    }
    child.answer("behind/ask", { kept: true });
    expect(await settled(answer, "behind/ask")).toEqual({ kind: "result", result: { kept: true } });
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
