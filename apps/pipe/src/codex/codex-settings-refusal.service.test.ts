import { expect, test } from "bun:test";
import { controlLine, createLineStream, findControlReply, type LineStream } from "../acp/_acp-fake.ts";
import { answerTo as agyAnswerTo } from "../acp/_acp-settings-write.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonValue } from "../acp/acp-json.types.ts";
import type { FakeRpc } from "./_codex-fake-rpc.ts";
import { createFakeCodex } from "./_codex-fake-server.ts";
import type { CodexSessionDeps } from "./codex.types.ts";
import { CODEX_MODEL_PREFIX } from "./codex-protocol.policy.ts";
import { runCodexSession } from "./codex-session.service.ts";

/*
 * A settings write on a Codex session gets the answer the agy translator gives: an effort is applied, alone or with
 * the Ultracode setting Desktop pushes beside it, and every other write is refused whole by the names of its keys and
 * permission kinds, never their values. Codex
 * applies none of Claude Code's permission rules, so the start-session launch rule the agy translator takes is
 * refused here too, naming its kind. Issue #135: Desktop is never told rules are in force when nothing applies them.
 */

const RULE_TEXT = "Bash(cat /work/zq-owner/zq-notes.txt)";
const FOLDER_PATH = "/work/zq-owner/zq-folder";
const SETTING_VALUE = "value-that-must-not-be-logged";
const LONG_NAME_LENGTH = 200;
const ODD_KEY = `weird key\n${"x".repeat(LONG_NAME_LENGTH)}`;
const MANY_KEYS = 30;
const REPLY_LIMIT = 600;
const START_SESSION_RULE = "mcp__ccd_session__start_session";
const MORE_LEFT_OUT = /and \d+ more/u;

interface CodexWorld {
  readonly codex: FakeRpc;
  readonly emitted: JsonRecord[];
  readonly stdin: LineStream;
  readonly running: Promise<void>;
}

/** What Desktop reads of the reply to one settings write, the Codex calls made, and the effort its next turn has. */
interface CodexWriteAnswer {
  readonly subtype: string | undefined;
  readonly text: string;
  readonly code: string | undefined;
  readonly nextTurnEffort: JsonValue | undefined;
}

function codexDeps(emitted: JsonRecord[], codex: FakeRpc): CodexSessionDeps {
  let seq = 0;
  return {
    cwd: "/workspace/project",
    prefix: CODEX_MODEL_PREFIX,
    launch: parseClaudeArgs(["--model=claude-oai--6.2-sol", "--session-id=codex-settings-refusal"]),
    now: () => Date.now(),
    uuid: (): string => {
      seq += 1;
      return `c-${seq}`;
    },
    writeLine: (line: JsonRecord): void => {
      emitted.push(line);
    },
    log: (): void => undefined,
    startCodex: () => Promise.resolve({ connection: codex.connection, reason: "" }),
    startSdkBridge: () =>
      Promise.resolve({ urlPrefix: "http://127.0.0.1:1/mcp", token: "t", close: (): void => undefined }),
    openTranscript: () => ({
      readExisting: () => Promise.resolve(undefined),
      appendLine: (): Promise<void> => Promise.resolve(),
    }),
    openSessionRecord: () => ({ write: () => Promise.resolve(), remove: () => Promise.resolve() }),
  };
}

function fakeCodex(): FakeRpc {
  let turns = 0;
  return createFakeCodex((method) => {
    if (method === "initialize") {
      return { kind: "result", result: { userAgent: "codex/0.170.0" } };
    }
    if (method === "thread/start") {
      return { kind: "result", result: { thread: { id: "thread-1" } } };
    }
    if (method === "turn/start") {
      turns += 1;
      return { kind: "result", result: { turn: { id: `turn-${turns}` } } };
    }
    return { kind: "result", result: {} };
  });
}

function userLine(uuid: string, content: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

function turnStartOf(world: CodexWorld): JsonRecord | undefined {
  const call = world.codex.calls.find((entry) => entry.method === "turn/start");
  return call?.params;
}

/** Sends one settings write to a running Codex session, then one message, and returns the reply and the turn's effort. */
async function codexAnswerTo(settings: JsonValue | undefined): Promise<CodexWriteAnswer> {
  const codex = fakeCodex();
  const emitted: JsonRecord[] = [];
  const stdin = createLineStream();
  const running = runCodexSession(codexDeps(emitted, codex), stdin.iterable);
  const world: CodexWorld = { codex, emitted, stdin, running };
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(emitted, "init-1") !== undefined, "initialize answered");
  stdin.push(controlLine("write-1", { subtype: "apply_flag_settings", settings }));
  await waitUntil(() => findControlReply(emitted, "write-1") !== undefined, "the write's answer");
  stdin.push(userLine("u-1", "Start"));
  await waitUntil(() => turnStartOf(world) !== undefined, "Codex given the message");
  const response = recordField(findControlReply(emitted, "write-1"), "response");
  const answer: CodexWriteAnswer = {
    subtype: stringField(response, "subtype"),
    text: stringField(response, "error") ?? "",
    code: stringField(response, "error_code"),
    nextTurnEffort: turnStartOf(world)?.effort,
  };
  codex.emit({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
  });
  await waitUntil(() => emitted.some((frame) => frame.type === "result"), "the message's result");
  stdin.end();
  await running;
  return answer;
}

/** Which of the private strings the write carried appear in a reply; none may. */
function leaksIn(text: string): readonly string[] {
  const carried = [RULE_TEXT, FOLDER_PATH, SETTING_VALUE, "zq-notes", "zq-owner", ODD_KEY];
  return carried.filter((part) => text.includes(part));
}

const MANY_KEY_SETTINGS = Object.fromEntries(
  Array.from({ length: MANY_KEYS }, (_, index) => [
    `key${String(MANY_KEYS - index).padStart(2, "0")}`,
    index,
  ]),
);

const REFUSED_WRITES = [
  ["a missing settings object", undefined],
  ["a settings value that is not an object", SETTING_VALUE],
  ["an empty settings object", {}],
  [
    "other keys a program setting carries",
    { model: SETTING_VALUE, autoMode: { rules: [RULE_TEXT] }, [ODD_KEY]: 1 },
  ],
  ["effort beside other keys", { effortLevel: "high", autoMode: { rules: [RULE_TEXT] } }],
  ["an effort value that is not text", { effortLevel: 7 }],
  ["an effort value of only spaces", { effortLevel: "  " }],
  ["an Ultracode that is not true or false beside an effort", { effortLevel: "high", ultracode: "false" }],
  [
    "another key beside an effort and Ultracode",
    { effortLevel: "high", ultracode: false, model: SETTING_VALUE },
  ],
  ["many keys", MANY_KEY_SETTINGS],
] as const;

test.each(REFUSED_WRITES)(
  "%s is refused on Codex with the agy translator's answer",
  async (_name, settings) => {
    const agy = await agyAnswerTo(settings);
    const codex = await codexAnswerTo(settings);
    expect(codex.subtype).toBe("error");
    expect(codex.code).toBe("unsupported_request");
    expect(codex.subtype).toBe(agy.subtype);
    expect(codex.text).toBe(agy.text);
    expect(codex.text).toStartWith("Unsupported settings; no settings changed.");
    expect(codex.nextTurnEffort).toBeUndefined();
    expect(leaksIn(codex.text)).toEqual([]);
    expect(codex.text.length).toBeLessThan(REPLY_LIMIT);
  },
);

test("a write naming many keys names them sorted and counts the rest, as agy does", async () => {
  const codex = await codexAnswerTo(MANY_KEY_SETTINGS);
  expect(codex.text).toContain("key01, key02, key03");
  expect(codex.text).not.toContain("key30");
  expect(codex.text).toMatch(MORE_LEFT_OUT);
});

test.each([
  ["switched off", false],
  ["switched on", true],
] as const)(
  "an effort Desktop pushes with Ultracode %s beside it is applied on Codex, as agy takes it",
  async (_name, ultracode) => {
    const agy = await agyAnswerTo({ effortLevel: "high", ultracode });
    const codex = await codexAnswerTo({ effortLevel: "high", ultracode });
    expect(codex.subtype).toBe("success");
    expect(codex.subtype).toBe(agy.subtype);
    expect(codex.nextTurnEffort).toBe("high");
  },
);

test("Ultracode alone is answered as taken on Codex and sets no effort", async () => {
  const agy = await agyAnswerTo({ ultracode: false });
  const codex = await codexAnswerTo({ ultracode: false });
  expect(codex.subtype).toBe("success");
  expect(codex.subtype).toBe(agy.subtype);
  expect(codex.nextTurnEffort).toBeUndefined();
});

test("effortLevel alone is applied on Codex and passed on the next turn, as agy takes it", async () => {
  const agy = await agyAnswerTo({ effortLevel: "high" });
  const codex = await codexAnswerTo({ effortLevel: "high" });
  expect(codex.subtype).not.toBe("error");
  expect(codex.subtype).toBe(agy.subtype);
  expect(codex.nextTurnEffort).toBe("high");
});

test("the start-session launch rule the agy translator takes is refused on Codex, naming its kind only", async () => {
  const write = { permissions: { ask: [START_SESSION_RULE] } };
  const agy = await agyAnswerTo(write);
  const codex = await codexAnswerTo(write);
  expect(agy.subtype).not.toBe("error");
  expect(codex.subtype).toBe("error");
  expect(codex.code).toBe("unsupported_request");
  expect(codex.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(codex.text).toContain("Codex applies none of Claude Code's permission rules.");
  expect(codex.text).toContain("Permission kinds refused: ask.");
  expect(codex.text).not.toContain(START_SESSION_RULE);
  expect(codex.nextTurnEffort).toBeUndefined();
});

test("a permissions write with other kinds and keys names them all and applies nothing", async () => {
  const write = {
    permissions: { allow: [RULE_TEXT], additionalDirectories: [FOLDER_PATH] },
    autoMode: { rules: [RULE_TEXT] },
    effortLevel: "high",
  };
  const codex = await codexAnswerTo(write);
  expect(codex.subtype).toBe("error");
  expect(codex.code).toBe("unsupported_request");
  expect(codex.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(codex.text).toContain("additionalDirectories, allow");
  expect(codex.text).toContain("Other settings keys in the write, none applied: autoMode, effortLevel.");
  expect(codex.nextTurnEffort).toBeUndefined();
  expect(leaksIn(codex.text)).toEqual([]);
});

test("permissions that are not an object are named as such, with the value never echoed", async () => {
  const codex = await codexAnswerTo({ permissions: SETTING_VALUE });
  expect(codex.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(codex.text).toContain("permissions was not an object.");
  expect(leaksIn(codex.text)).toEqual([]);
});
