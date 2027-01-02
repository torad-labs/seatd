import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { answerTo as agyAnswerTo } from "../acp/_acp-settings-write.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonValue } from "../acp/acp-json.types.ts";
import {
  DEFAULT_EDGES,
  endTurn,
  initialized,
  openWorld,
  resultsOf,
  userLine,
} from "./_codex-send-now-world.ts";

/*
 * A settings write on a Codex session gets the answer the agy translator gives: an effort is applied whatever rides
 * along, the keys not taken named in the reply, and a write with nothing to take is refused by the names of its keys and
 * permission kinds, never their values. Codex enforces none of Claude Code's permission rules, so the start-session
 * launch rule the agy translator takes is said here not to be in force, naming its kind. Issue #135: Desktop is never
 * told rules are in force when nothing applies them. What a permissions write does change is
 * `codex-session-folders.service.test.ts`.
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

interface CodexWriteAnswer {
  readonly subtype: string | undefined;
  readonly text: string;
  readonly code: string | undefined;
  readonly nextTurnEffort: JsonValue | undefined;
}

/** Each write is followed by a real turn in the same session. A partial application cannot hide behind a restart. */
async function codexAnswers<T extends string>(
  rows: readonly (readonly [T, JsonValue | undefined])[],
): Promise<Map<T, CodexWriteAnswer>> {
  const world = openWorld({
    ...DEFAULT_EDGES,
    argv: ["--model=claude-oai--6.2-sol", "--session-id=codex-settings-refusal"],
  });
  await initialized(world);
  const answers = new Map<T, CodexWriteAnswer>();
  for (const [index, [name, settings]] of rows.entries()) {
    const turn = index + 1;
    const id = `write-${turn}`;
    world.stdin.push(controlLine(id, { subtype: "apply_flag_settings", settings }));
    await waitUntil(() => findControlReply(world.emitted, id) !== undefined, `${name} answered`);
    world.stdin.push(userLine(`u-${turn}`));
    await waitUntil(() => world.given.length === turn, `${name}: next turn`);
    const response = recordField(findControlReply(world.emitted, id), "response");
    const started = world.codex.calls.filter((entry) => entry.method === "turn/start").at(-1);
    answers.set(name, {
      subtype: stringField(response, "subtype"),
      text: stringField(response, "error") ?? stringField(recordField(response, "response"), "message") ?? "",
      code: stringField(response, "error_code"),
      nextTurnEffort: started?.params.effort,
    });
    endTurn(world, `turn-${turn}`);
    await waitUntil(() => resultsOf(world).length === turn, `${name}: result`);
  }
  world.stdin.end();
  await world.running;
  return answers;
}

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
  ["an effort value that is not text", { effortLevel: 7 }],
  ["an effort value of only spaces", { effortLevel: "  " }],
  ["many keys", MANY_KEY_SETTINGS],
] as const;
test("Codex and agy refuse the same unsupported settings without applying effort or exposing values", async () => {
  const messages = await codexAnswers(REFUSED_WRITES);
  for (const [name, settings] of REFUSED_WRITES) {
    const agy = await agyAnswerTo(settings);
    const codex = messages.get(name);
    if (codex === undefined) {
      throw new Error(name);
    }
    expect(codex.subtype, name).toBe("error");
    expect(codex.code, name).toBe("unsupported_request");
    expect(codex.subtype, name).toBe(agy.subtype);
    expect(codex.text, name).toBe(agy.text);
    expect(codex.text, name).toStartWith("Unsupported settings; no settings changed.");
    expect(codex.nextTurnEffort, name).toBeUndefined();
    expect(leaksIn(codex.text), name).toEqual([]);
    expect(codex.text.length, name).toBeLessThan(REPLY_LIMIT);
  }
  const text = messages.get("many keys")?.text;
  expect(text).toContain("key01, key02, key03");
  expect(text).not.toContain("key30");
  expect(text).toMatch(MORE_LEFT_OUT);
});

test("boolean Ultracode preserves the requested effort and cannot set one on its own", async () => {
  const writes = [
    ["alone", { ultracode: false }, undefined],
    ["effort only", { effortLevel: "high" }, "high"],
    ["disabled", { effortLevel: "high", ultracode: false }, "high"],
    ["enabled", { effortLevel: "high", ultracode: true }, "high"],
  ] as const;
  // Keep the effort cases independent: a previous high effort must not make the next write pass.
  for (const [name, settings, effort] of writes) {
    const agy = await agyAnswerTo(settings);
    const answers = await codexAnswers([[name, settings]]);
    expect(agy.subtype, name).toBe("success");
    expect(answers.get(name), name).toMatchObject({ subtype: "success", nextTurnEffort: effort });
  }
});

test("an effort beside keys Codex and agy do not take is applied, and the reply names those keys alone", async () => {
  const writes = [
    ["another key", { effortLevel: "high", autoMode: { rules: [RULE_TEXT] } }, "Keys not applied: autoMode."],
    ["a malformed Ultracode", { effortLevel: "low", ultracode: "false" }, "Keys not applied: ultracode."],
    [
      "another key and Ultracode",
      { effortLevel: "high", ultracode: false, model: SETTING_VALUE },
      "Keys not applied: model.",
    ],
    ["the same again", { effortLevel: "high", model: SETTING_VALUE }, "Keys not applied: model."],
  ] as const;
  const answers = await codexAnswers(writes.map(([name, settings]) => [name, settings] as const));
  for (const [name, settings, text] of writes) {
    const agy = await agyAnswerTo(settings);
    expect(agy, name).toMatchObject({ subtype: "success", text });
    expect(answers.get(name), name).toMatchObject({
      subtype: "success",
      text,
      nextTurnEffort: settings.effortLevel,
    });
  }
});

test("Codex takes what it can of a permissions write, and names the rules it does not enforce", async () => {
  const launch = { permissions: { ask: [START_SESSION_RULE] } };
  expect((await agyAnswerTo(launch)).subtype).not.toBe("error");
  const mixed = {
    permissions: { allow: [RULE_TEXT], additionalDirectories: [FOLDER_PATH] },
    autoMode: { rules: [RULE_TEXT] },
    effortLevel: "high",
  };
  const replies = await codexAnswers([
    ["launch", launch],
    ["malformed", { permissions: SETTING_VALUE }],
    ["mixed", mixed],
    ["effort beside a refused kind", { permissions: { defaultMode: SETTING_VALUE }, effortLevel: "low" }],
  ]);
  for (const [name, subtype, note, nextTurnEffort] of [
    [
      "launch",
      "error",
      "Codex does not enforce permission rules: the write's ask rules are not in force.",
      undefined,
    ],
    ["malformed", "error", "no settings changed. permissions was not an object.", undefined],
    ["mixed", "success", "Keys not applied: autoMode.", "high"],
    [
      "effort beside a refused kind",
      "error",
      "Codex does not enforce permission rules: the write's defaultMode rules are not in force.",
      "low",
    ],
  ] as const) {
    const reply = replies.get(name);
    expect(reply, name).toMatchObject({ subtype, nextTurnEffort });
    const text = reply?.text ?? "";
    expect(text, name).toContain(note);
    expect(text, name).not.toContain(START_SESSION_RULE);
    expect(leaksIn(text), name).toEqual([]);
  }
});
