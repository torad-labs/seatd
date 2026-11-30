import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
} from "./_acp-fake.ts";
import type { AcpAnswer, AcpConnection, JsonRecord } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * No `agy` outlives the bridge that started it. A child answering `initialize` is spawned but not yet any live
 * session's, so nothing used to own it: a forced end withdrew the record, the socket and the key, closed the
 * bridge's pipes and left that child running. The session owns every connection from the moment it starts one,
 * and closing a connection ends its child.
 */

const ARGV = ["--model=claude-antigravity--gem-4-neon"];

/** An `agy` that takes `initialize` and never answers it, recording every close it is told of. */
function stuckAgy(): { readonly agy: FakeAgy; readonly reached: Promise<void>; readonly closes: string[] } {
  const fake = createFakeAgy((): Promise<AcpAnswer> => new Promise<AcpAnswer>(() => undefined));
  const reached = Promise.withResolvers<void>();
  const closes: string[] = [];
  const connection: AcpConnection = {
    ...fake.connection,
    request: (method: string, params: JsonRecord): Promise<AcpAnswer> => {
      if (method === "initialize") {
        reached.resolve();
      }
      return fake.connection.request(method, params);
    },
    close: (): void => {
      closes.push("agy closed");
      fake.connection.close();
    },
  };
  return { agy: { ...fake, connection }, reached: reached.promise, closes };
}

test("a forced end closes an agy still answering initialize, without waiting for it", async () => {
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
