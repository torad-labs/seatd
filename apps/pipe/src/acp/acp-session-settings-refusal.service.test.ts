import { expect, test } from "bun:test";
import { answerTo } from "./_acp-settings-write.ts";

/*
 * A settings write `agy` cannot take is refused whole, and the refusal names what it did not apply: the keys of the
 * write and the kinds of its permissions, never a value, because Desktop writes the reply into its own log.
 */

const RULE_TEXT = "Bash(cat /work/zq-owner/zq-notes.txt)";
const FOLDER_PATH = "/work/zq-owner/zq-folder";
const SETTING_VALUE = "value-that-must-not-be-logged";
const LONG_NAME_LENGTH = 200;
const ODD_KEY = `weird key\n${"x".repeat(LONG_NAME_LENGTH)}`;
const MANY_KEYS = 30;
const REPLY_LIMIT = 600;
const MORE_LEFT_OUT = /and \d+ more/u;

/** Which of the private strings the write carried appear in a reply; none may. */
function leaksIn(text: string): readonly string[] {
  const carried = [RULE_TEXT, FOLDER_PATH, SETTING_VALUE, "zq-notes", "zq-owner", ODD_KEY];
  return carried.filter((part) => text.includes(part));
}

test("a settings write of other keys is refused by name, and no value is repeated", async () => {
  const answer = await answerTo({ model: SETTING_VALUE, autoMode: { rules: [RULE_TEXT] }, [ODD_KEY]: 1 });
  expect(answer).toMatchObject({ subtype: "error", code: "unsupported_request" });
  expect(answer.text).toStartWith("Unsupported settings; no settings changed.");
  expect(answer.text).toContain("autoMode");
  expect(answer.text).toContain("model");
  expect(answer.text).toContain("weirdkey");
  expect(answer.text.length).toBeLessThan(REPLY_LIMIT);
  expect(leaksIn(answer.text)).toEqual([]);
});

test("a mixed write says nothing was applied, effort included", async () => {
  const answer = await answerTo({ effortLevel: "high", autoMode: { rules: [RULE_TEXT] } });
  expect(answer.text).toStartWith("Unsupported settings; no settings changed.");
  expect(answer.text).toContain("autoMode");
  expect(answer.text).toContain("effortLevel");
  expect(answer.text).toContain("effortLevel included");
  expect(answer.text).toContain("effortLevel is passed only when it is the write's sole key");
  expect(answer.text).not.toContain("agy takes");
  expect(answer.text).not.toContain("high");
  expect(leaksIn(answer.text)).toEqual([]);
});

test("an effort write whose value is not usable is named, not echoed", async () => {
  const answer = await answerTo({ effortLevel: 7 });
  expect(answer.text).toStartWith("Unsupported settings; no settings changed.");
  expect(answer.text).toContain("effortLevel");
});

test.each([
  ["a missing settings object", undefined, "no settings object"],
  ["a settings value that is not an object", SETTING_VALUE, "not an object"],
  ["an empty settings object", {}, "no keys"],
] as const)("%s is named as such", async (_name, settings, words) => {
  const answer = await answerTo(settings);
  expect(answer.text).toStartWith("Unsupported settings; no settings changed.");
  expect(answer.text).toContain(words);
  expect(leaksIn(answer.text)).toEqual([]);
});

test("a long list of keys is capped, sorted and counted", async () => {
  const settings = Object.fromEntries(
    Array.from({ length: MANY_KEYS }, (_, index) => [
      `key${String(MANY_KEYS - index).padStart(2, "0")}`,
      index,
    ]),
  );
  const answer = await answerTo(settings);
  expect(answer.text).toContain("key01, key02, key03");
  expect(answer.text).not.toContain("key30");
  expect(answer.text).toMatch(MORE_LEFT_OUT);
});

test("a permission kind the session does not take is named by kind, with no rule or folder", async () => {
  const answer = await answerTo({
    permissions: { allow: [RULE_TEXT], additionalDirectories: [FOLDER_PATH], defaultMode: SETTING_VALUE },
  });
  expect(answer).toMatchObject({ subtype: "error", code: "unsupported_request" });
  expect(answer.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(answer.text).toContain("Permission kinds refused: defaultMode.");
  expect(leaksIn(answer.text)).toEqual([]);
});

test("a rule or folder the session cannot honor is named by kind, not by rule or folder", async () => {
  const answer = await answerTo({
    permissions: { ask: ["Read(./zq-owner/zq-notes.txt)"], additionalDirectories: ["zq-owner/zq-folder"] },
  });
  expect(answer.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(answer.text).toContain("inside an accepted kind: additionalDirectories, ask");
  expect(leaksIn(answer.text)).toEqual([]);
});

test("Desktop's rules and folder grants are taken whole, and nothing of them is repeated", async () => {
  const answer = await answerTo({
    permissions: { allow: [RULE_TEXT], additionalDirectories: [FOLDER_PATH] },
  });
  expect(answer).toMatchObject({ subtype: "success" });
});

test("permissions beside other settings name the other keys and apply nothing", async () => {
  const answer = await answerTo({ permissions: { deny: [] }, effortLevel: "high", [ODD_KEY]: 1 });
  expect(answer.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(answer.text).toContain("effortLevel");
  expect(answer.text).toContain("none applied");
  expect(answer.text).not.toContain("high");
  expect(leaksIn(answer.text)).toEqual([]);
});

test("permissions that are not an object are named as such", async () => {
  const answer = await answerTo({ permissions: SETTING_VALUE });
  expect(answer.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(answer.text).toContain("permissions was not an object");
  expect(leaksIn(answer.text)).toEqual([]);
});
