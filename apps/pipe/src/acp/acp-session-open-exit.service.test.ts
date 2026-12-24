import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy } from "./_acp-fake-connection.ts";
import type { AgentAnswer, AgyConnection } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * No `agy` outlives the bridge that started it. A child still opening is spawned but not yet any live session's, so
 * nothing used to own it: a forced end withdrew the record, the socket and the key, closed the bridge's pipes and left
 * that child running. The session owns every connection from the moment it starts one, and closing a connection ends
 * its child.
 */

const ARGV = ["--model=claude-antigravity--gem-4-neon"];

/** An `agy` that is asked to open and never does, recording every close it is told of. */
function stuckAgy(): { readonly agy: FakeAgy; readonly reached: Promise<void>; readonly closes: string[] } {
  const reached = Promise.withResolvers<void>();
  const fake = createFakeAgy((): Promise<AgentAnswer> => {
    reached.resolve();
    return Promise.withResolvers<AgentAnswer>().promise;
  });
  const closes: string[] = [];
  const connection: AgyConnection = {
    ...fake.connection,
    close: (): void => {
      closes.push("agy closed");
      fake.connection.close();
    },
  };
  return { agy: { ...fake, connection }, reached: reached.promise, closes };
}

test("a forced end closes an agy that is still opening, without waiting for it", async () => {
  const stuck = stuckAgy();
  const harness = createSessionHarness({ argv: ARGV, agy: stuck.agy });
  const stdin = createLineStream();
  let forceEnd: (() => void) | undefined;
  // The session runs on past this test, as it does past a signal: what is proven is what the forced end leaves.
  void runAcpSession(harness.deps, stdin.iterable, {
    onPart: (withdraw: () => void): void => {
      forceEnd = withdraw;
    },
  }).catch((error: unknown) => {
    reportError(error);
  });
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", message: { role: "user", content: "hello" } });
  await stuck.reached;

  forceEnd?.();

  expect(stuck.closes).toEqual(["agy closed"]);
  stdin.end();
});
