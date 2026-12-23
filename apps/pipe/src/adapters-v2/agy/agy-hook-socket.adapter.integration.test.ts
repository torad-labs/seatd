import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { askSession, listenForHooks } from "./agy-hook-socket.adapter.ts";
import { hooksFileOf } from "./agy-hooks-file.policy.ts";

const LARGE_CHARS = 2_000_000;

/* A hook asks its session over a real socket, and a call nobody could be asked about is refused by a real shell. */

async function inFolder(use: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(`${tmpdir()}/agy-hook-`);
  try {
    await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** What the shell answers `agy` before a call, when the hook's own command is `command`. */
async function answerBeforeCall(command: string): Promise<unknown> {
  const file = JSON.parse(JSON.stringify(hooksFileOf(command)));
  const asked: string = file["seatd-pipe"].PreToolUse[0].hooks[0].command;
  return JSON.parse(await new Response(Bun.spawn(["sh", "-c", asked], { stderr: "ignore" }).stdout).text());
}

test("a hook waits for its session's answer, however large either is", async () => {
  await inFolder(async (dir) => {
    const large = "x".repeat(LARGE_CHARS);
    const waiting = Promise.withResolvers<{ payload: JsonRecord; answer(given: JsonRecord): void }>();
    const listener = listenForHooks(dir, (taken, reply) =>
      waiting.resolve({ payload: taken, answer: reply }),
    );
    const asked = askSession(dir, { large });
    const { payload, answer } = await waiting.promise;
    expect(payload).toEqual({ large });
    answer({ decision: "allow", large });
    expect(await asked).toEqual({ decision: "allow", large });
    listener.close();
  });
});

test("a hook whose session is gone is told nothing", async () => {
  await inFolder(async (dir) => {
    const asked = Promise.withResolvers<void>();
    const listener = listenForHooks(dir, () => asked.resolve());
    const answer = askSession(dir, {});
    await asked.promise;
    listener.close();
    await expect(answer).rejects.toThrow("the session ended before it answered");
  });
});

test("a call is refused when the hook cannot run or fails, and never when it answers", async () => {
  expect(await answerBeforeCall("/nonexistent/seatd-pipe")).toMatchObject({ decision: "deny" });
  expect(await answerBeforeCall('printf \'{"decision":"allow"}\'; exit 1')).toMatchObject({
    decision: "deny",
  });
  expect(await answerBeforeCall('printf \'{"decision":"allow"}\'')).toEqual({ decision: "allow" });
});
