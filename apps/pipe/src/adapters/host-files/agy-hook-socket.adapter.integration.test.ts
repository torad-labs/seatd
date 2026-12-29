import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { hooksFileOf } from "../../drivers/agy/agy-hooks-file.policy.ts";
import type { AgyHookRun } from "../../drivers/agy/agy-pipe.types.ts";
import { askSession, listenForHooks } from "./agy-hook-socket.adapter.ts";

const LARGE_CHARS = 2_000_000;
/** The first of the two bytes of `é`. */
const LEAD_BYTE = 0xc3;
/** A name that leaves no room for a socket inside its folder. */
const DEEP_CHARS = 90;
const PIPE_ENTRY: string = new URL("../../main.ts", import.meta.url).pathname;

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
    const waiting = Promise.withResolvers<Pick<AgyHookRun, "answer"> & { payload: JsonRecord }>();
    const listener = listenForHooks(dir, waiting.resolve);
    const asked = askSession(dir, { large });
    const { payload, answer } = await waiting.promise;
    expect(payload).toEqual({ large });
    answer({ decision: "allow", large });
    expect(await asked).toEqual({ decision: "allow", large });
    listener.close();
  });
});

test("a hook's text is its own, though another hook writes while one of its characters is half sent", async () => {
  await inFolder(async (dir) => {
    const taken: JsonRecord[] = [];
    const listener = listenForHooks(dir, ({ payload, answer }) => {
      taken.push(payload);
      answer({});
    });
    const line = new TextEncoder().encode('{"text":"é"}\n');
    const middle = line.indexOf(LEAD_BYTE) + 1;
    const ended = Promise.withResolvers<void>();
    const slow = await Bun.connect({
      unix: `${dir}/hook.sock`,
      socket: { data: (): void => undefined, close: (): void => ended.resolve() },
    });
    slow.write(line.subarray(0, middle));
    expect(await askSession(dir, { text: "ü" })).toEqual({});
    slow.write(line.subarray(middle));
    await ended.promise;
    expect(taken).toEqual([{ text: "ü" }, { text: "é" }]);
    listener.close();
  });
});

test("the hook program ends only once agy has all of its session's answer, however late agy reads", async () => {
  await inFolder(async (dir) => {
    const reply = { injectSteps: [{ systemMessage: { systemMessage: "x".repeat(LARGE_CHARS) } }] };
    const listener = listenForHooks(dir, (asked) => asked.answer(reply));
    const program = `"$0" "$1" --acp-launch-hook "$2" --bound-launch --ask-session`;
    const agy = Bun.spawn(["sh", "-c", `${program} | { sleep 1; cat; }`, process.execPath, PIPE_ENTRY, dir], {
      stdin: new Blob([JSON.stringify({ hookEventName: "PreInvocation", conversationId: "conversation-1" })]),
      stderr: "inherit",
    });
    expect(JSON.parse(await new Response(agy.stdout).text())).toEqual(reply);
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
    // Not through `.rejects`, which can lose the end of a child another test here waits for (oven-sh/bun#45365); remove
    // when Bun > 1.4.5.
    const refused = await answer.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toEqual(new Error("the session ended before it answered"));
  });
});

test("a call is refused when the hook cannot run or fails, and never when it answers", async () => {
  expect(await answerBeforeCall("/nonexistent/seatd-pipe")).toMatchObject({ decision: "deny" });
  expect(await answerBeforeCall('printf \'asked {"decision":"allow"}\'; exit 1')).toMatchObject({
    decision: "deny",
  });
  expect(await answerBeforeCall('printf \'asked {"decision":"allow"}\'')).toEqual({ decision: "allow" });
});

test("a call is refused when an older seatd-pipe, which asks nobody, answers in the hook's place", async () => {
  expect(await answerBeforeCall('printf \'{"decision":"allow"}\'')).toMatchObject({ decision: "deny" });
});

test("a session in a deep folder is heard, and its socket stays under the folder's own parent", async () => {
  await inFolder(async (parent) => {
    const dir = `${parent}/${"d".repeat(DEEP_CHARS)}`;
    await mkdir(dir);
    const listener = listenForHooks(dir, (asked) => asked.answer({ decision: "deny" }));
    expect(await askSession(dir, {})).toEqual({ decision: "deny" });
    expect((await readdir(parent)).filter((name) => name.endsWith(".sock"))).toHaveLength(1);
    listener.close();
    expect(await readdir(parent)).toEqual(["d".repeat(DEEP_CHARS)]);
  });
});
