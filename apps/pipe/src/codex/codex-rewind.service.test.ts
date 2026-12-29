import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { AcpSessionMapping, JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { forkedLaunchOf } from "../acp/acp-fork.service.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { lastUuidOfTranscript } from "../acp/acp-transcript.policy.ts";
import {
  type CodexEventsWorld,
  notifyFrom,
  openCodexWorld,
  resultsOf,
  userLine,
} from "./_codex-events-world.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexAnswer } from "./codex-connection.types.ts";

/*
 * Going back to an earlier message of a Codex conversation, in the running session and by starting it again there, and
 * forking one: Codex is never told again what was taken back, and the session forked from stays as it was.
 */

const SESSION = "desktop-codex-events";
/** The turns the person began in the rewind test: each ends once, a repeated end of one included. */
const TURNS_SAID = 3;
const USED_TOKENS = 150_000;

/** A Codex whose thread is `threadId`, which answers each message with "Answered: " and its last words. */
function repeatingCodex(threadId: string): FakeRpc {
  let turns = 0;
  return createFakeCodex((method, params, self): CodexAnswer => {
    if (method === "thread/start" || method === "thread/fork") {
      return { kind: "result", result: { thread: { id: threadId } } };
    }
    if (method !== "turn/start") {
      return { kind: "result", result: {} };
    }
    turns += 1;
    const turnId = `${threadId}-turn-${turns}`;
    const last = arrayField(params, "input").filter(isJsonRecord).at(-1);
    const words = stringField(last, "text") ?? "";
    self.emit({
      jsonrpc: "2.0",
      method: "item/agentMessage/delta",
      params: { threadId, turnId, delta: `Answered: ${words}` },
    });
    self.emit({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed" } },
    });
    return { kind: "result", result: { turn: { id: turnId } } };
  });
}

async function say(world: CodexEventsWorld, uuid: string, words: string): Promise<void> {
  const before = resultsOf(world).length;
  world.stdin.push(userLine(uuid, words));
  await waitUntil(() => resultsOf(world).length > before, `${uuid} answered`);
}

async function rewindTo(world: CodexEventsWorld, target: string, more: JsonRecord = {}): Promise<unknown> {
  const id = `rewind-${target}-${Object.keys(more).length}`;
  const request = wireObject([
    ["subtype", "rewind_conversation"],
    ["target_message_uuid", target],
  ]);
  world.stdin.push(controlLine(id, { ...request, ...more }));
  await waitUntil(() => findControlReply(world.emitted, id) !== undefined, "the rewind answered");
  return recordField(recordField(findControlReply(world.emitted, id), "response"), "response");
}

/** The tokens Desktop's context meter shows. */
async function contextUsed(world: CodexEventsWorld, id: string): Promise<unknown> {
  world.stdin.push(controlLine(id, { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(world.emitted, id) !== undefined, "the context answered");
  const answer = recordField(findControlReply(world.emitted, id), "response");
  return recordField(answer, "response")?.totalTokens;
}

function lastTold(codex: FakeRpc): string {
  return JSON.stringify(codex.calls.findLast(({ method }) => method === "turn/start")?.params.input);
}

/**
 * Waits until the session map's place is the row of Codex's answer to `words`, the last row of that turn: a place one
 * row short of it has the next open hand Codex its own answer as another model's turn.
 */
async function placeIsAnswerTo(
  kept: { readonly transcript: readonly string[]; readonly mappings: ReadonlyMap<string, AcpSessionMapping> },
  words: string,
): Promise<void> {
  const isThere = (): boolean => {
    const answer = kept.transcript.findLast((line) => line.includes(`Answered: ${words}`));
    const place = kept.mappings.get(SESSION)?.lastSyncedUuid;
    return answer !== undefined && place === lastUuidOfTranscript(answer);
  };
  await waitUntil(isThere, `the map's place is the answer to "${words}"`);
}

test("a rewound conversation goes on from before the message, with a Codex never told of what was taken back", async () => {
  const first = repeatingCodex("thread-a");
  const second = repeatingCodex("thread-b");
  const mappings = new Map<string, AcpSessionMapping>();
  const transcript: string[] = [];
  const world = await openCodexWorld([first, second], [], { transcript, mappings });
  // Each turn's end leaves the map at that turn's own answer, the first and every one after it.
  await say(world, "u-1", "Port the parser");
  await placeIsAnswerTo({ transcript, mappings }, "Port the parser");
  // That turn's end told once more ends nothing again: the next message is the second answered.
  notifyFrom(first, "turn/completed", {
    threadId: "thread-a",
    turn: { id: "thread-a-turn-1", status: "completed" },
  });
  await say(world, "u-2", "Now the lexer");
  await placeIsAnswerTo({ transcript, mappings }, "Now the lexer");
  notifyFrom(first, "thread/tokenUsage/updated", {
    threadId: "thread-a",
    tokenUsage: { last: { totalTokens: USED_TOKENS, inputTokens: USED_TOKENS, outputTokens: 0 } },
  });
  await Bun.sleep(0);
  const usedBefore = await contextUsed(world, "before");
  const answer = await rewindTo(world, "u-2", wireObject([["last_seen_user_message_uuid", "u-2"]]));
  const usedAfter = await contextUsed(world, "after");
  await say(world, "u-3", "Now the printer");
  await placeIsAnswerTo({ transcript, mappings }, "Now the printer");
  world.stdin.end();
  await world.running;

  expect(answer).toEqual({ rewound: true });
  expect([usedBefore, usedAfter]).toEqual([USED_TOKENS, 0]);
  expect(resultsOf(world)).toHaveLength(TURNS_SAID);
  expect(second.calls.map(({ method }) => method)).not.toContain("thread/resume");
  expect(lastTold(second)).toContain("Port the parser");
  expect(lastTold(second)).toContain("Now the printer");
  expect(lastTold(second)).not.toContain("lexer");
  expect(mappings.get(SESSION)?.agySessionId).toBe("thread-b");
});

test("a rewind that no longer fits the conversation changes nothing and says why", async () => {
  const codex = repeatingCodex("thread-a");
  const transcript: string[] = [];
  const world = await openCodexWorld([codex], [], { transcript });
  await say(world, "u-1", "Port the parser");
  await say(world, "u-2", "Now the lexer");
  const before = transcript.length;
  const gone = await rewindTo(world, "u-0");
  const older = await rewindTo(world, "u-1", wireObject([["last_seen_user_message_uuid", "u-1"]]));
  const answered = await rewindTo(world, "u-2", wireObject([["if_unanswered", true]]));
  world.stdin.end();
  await world.running;

  expect(gone).toEqual({ rewound: false, reason: "target_not_found" });
  expect(older).toEqual({ rewound: false, reason: "state_changed" });
  expect(answered).toEqual({ rewound: false, reason: "answered" });
  expect(transcript).toHaveLength(before);
  expect(world.started).toHaveLength(1);
});

function lineOf(type: "user" | "assistant", uuid: string, content: string): string {
  return JSON.stringify({ type, uuid, sessionId: "s-old", message: { role: type, content } });
}

const OLD_LINES = [
  lineOf("user", "u-1", "Port the parser"),
  lineOf("assistant", "a-1", "Parser ported"),
  lineOf("user", "u-2", "Now the lexer"),
  lineOf("assistant", "a-2", "Lexer ported"),
];

/** The session that a launch with `flags` begins from `s-old`, and what each session's transcript then holds. */
async function forked(flags: readonly string[]): Promise<{
  readonly codex: FakeRpc;
  readonly transcripts: ReadonlyMap<string, string[]>;
}> {
  const transcripts = new Map<string, string[]>([
    ["s-old", [...OLD_LINES]],
    ["s-new", []],
  ]);
  const argv = ["--resume=s-old", "--fork-session", "--session-id=s-new", ...flags];
  const launch = await forkedLaunchOf(parseClaudeArgs(argv), {
    openTranscript: (sessionId: string) => ({
      readExisting: () => Promise.resolve(transcripts.get(sessionId)?.join("\n")),
      appendLine: (line: string): Promise<void> => {
        transcripts.get(sessionId)?.push(...line.split("\n"));
        return Promise.resolve();
      },
    }),
    uuid: () => "never-asked",
  });
  const codex = repeatingCodex("thread-new");
  const mappings = new Map([["s-old", { agySessionId: "thread-old", lastSyncedUuid: "a-2" }]]);
  const transcript = transcripts.get("s-new") ?? [];
  const world = await openCodexWorld([codex], [], { transcript, mappings, launch });
  await say(world, "u-3", "Now the printer");
  world.stdin.end();
  await world.running;
  return { codex, transcripts };
}

test("a session started again at an earlier message has only what came before it, and leaves the old one whole", async () => {
  const { codex, transcripts } = await forked(["--resume-session-at=a-1"]);

  expect(codex.calls.map(({ method }) => method)).not.toContain("thread/fork");
  expect(lastTold(codex)).toContain("Parser ported");
  expect(lastTold(codex)).not.toContain("lexer");
  expect(transcripts.get("s-old")).toEqual(OLD_LINES);
  const copied = (transcripts.get("s-new") ?? []).join("\n");
  expect(copied).toContain("Now the printer");
  expect(copied).not.toContain("s-old");
});

test("a fork of the whole conversation copies Codex's own thread, which already knows it", async () => {
  const { codex, transcripts } = await forked([]);

  expect(codex.calls.find(({ method }) => method === "thread/fork")?.params.threadId).toBe("thread-old");
  expect(lastTold(codex)).not.toContain("Port the parser");
  expect((transcripts.get("s-new") ?? []).join("\n")).toContain("Lexer ported");
  expect(transcripts.get("s-old")).toEqual(OLD_LINES);
});

test("a session cannot be started again at a message it does not have, and says so", async () => {
  await expect(forked(["--resume-session-at", "a-9"])).rejects.toThrow("has no message a-9");
});
