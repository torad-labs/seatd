import { expect, test } from "bun:test";
import { answerTo } from "./_acp-settings-write.ts";

/*
 * The reply to a settings write names what was not applied of it: the keys of the write and the kinds of its
 * permissions, never a value, because Desktop writes the reply into its own log. A write is refused only when nothing of
 * it is applied.
 */

const RULE_TEXT = "Bash(cat /work/zq-owner/zq-notes.txt)";
const FOLDER_PATH = "/work/zq-owner/zq-folder";
const SETTING_VALUE = "value-that-must-not-be-logged";
const LONG_NAME_LENGTH = 200;
const ODD_KEY = `weird key\n${"x".repeat(LONG_NAME_LENGTH)}`;
const MANY_KEYS = 30;
const REPLY_LIMIT = 600;
const OMITTED = /agy takes|high|key30/u;

/** Which of the private strings the write carried appear in a reply; none may. */
function leaksIn(text: string): readonly string[] {
  const carried = [RULE_TEXT, FOLDER_PATH, SETTING_VALUE, "zq-notes", "zq-owner", ODD_KEY];
  return carried.filter((part) => text.includes(part));
}

test("a settings refusal lists only sanitized keys, distinguishing missing, malformed and empty writes", async () => {
  const settings = Object.fromEntries(
    Array.from({ length: MANY_KEYS }, (_, index) => [
      `key${String(MANY_KEYS - index).padStart(2, "0")}`,
      index,
    ]),
  );

  const writes = [
    ["missing", undefined, ["no settings object"]],
    ["malformed", SETTING_VALUE, ["not an object"]],
    ["empty", {}, ["no keys"]],
    ["bad effort", { effortLevel: 7 }, ["effortLevel"]],
    [
      "private values",
      { model: SETTING_VALUE, autoMode: { rules: [RULE_TEXT] }, [ODD_KEY]: 1 },
      ["autoMode", "model", "weirdkey"],
    ],
    ["capped and sorted", settings, ["key01, key02, key03", "and 22 more"]],
  ] as const;
  for (const [label, write, words] of writes) {
    const answer = await answerTo(write);
    expect(answer, label).toMatchObject({ subtype: "error", code: "unsupported_request" });
    expect(answer.text, label).toStartWith("Unsupported settings; no settings changed.");
    for (const part of words) {
      expect(answer.text, label).toContain(part);
    }
    expect(answer.text, label).not.toMatch(OMITTED);
    expect(answer.text.length, label).toBeLessThan(REPLY_LIMIT);
    expect(leaksIn(answer.text), label).toEqual([]);
  }
});

function effortsAsked(answer: Awaited<ReturnType<typeof answerTo>>): readonly unknown[] {
  return answer.agyCalls.filter((call) => call.method === "configure").map((call) => call.params.effort);
}

test("what a write may set is applied, and the reply names only by kind or key what is not", async () => {
  const permissions = { allow: [RULE_TEXT], additionalDirectories: [FOLDER_PATH] };
  const whole = await answerTo({ permissions, effortLevel: "high" });
  expect(whole).toMatchObject({ subtype: "success", text: "" });
  expect(effortsAsked(whole)).toEqual(["high"]);

  const writes = [
    [{ permissions, effortLevel: "high", [ODD_KEY]: 1 }, "Keys not applied: weirdkey", ["high"]],
    [{ effortLevel: "high", autoMode: { rules: [RULE_TEXT] } }, "Keys not applied: autoMode.", ["high"]],
    [
      { permissions: { ask: ["Read(zq-owner/**)"], additionalDirectories: ["zq-owner/zq-folder"] } },
      "not applied as written inside: additionalDirectories, ask.",
      [],
    ],
  ] as const;
  for (const [write, words, efforts] of writes) {
    const answer = await answerTo(write);
    expect(answer.subtype, words).toBe("success");
    expect(answer.text, words).toContain(words);
    expect(leaksIn(answer.text), words).toEqual([]);
    expect(effortsAsked(answer), words).toEqual(efforts);
  }
});

test("a permissions write that sets nothing is refused, naming its kinds", async () => {
  for (const [permissions, words] of [
    [{ allow: [RULE_TEXT], defaultMode: SETTING_VALUE }, "Permission kinds refused: defaultMode."],
    [SETTING_VALUE, "permissions was not an object"],
  ] as const) {
    const answer = await answerTo({ permissions });
    expect(answer, words).toMatchObject({ subtype: "error", code: "unsupported_request" });
    expect(answer.text, words).toStartWith("Unsupported permissions; no settings changed.");
    expect(answer.text, words).toContain(words);
    expect(leaksIn(answer.text), words).toEqual([]);
  }
});

test("an effort beside permissions that are refused is applied, and no success says of the permissions that they hold", async () => {
  const permissions = { deny: [RULE_TEXT], defaultMode: SETTING_VALUE };
  const answer = await answerTo({ permissions, effortLevel: "high", other: 1 });
  expect(answer).toMatchObject({ subtype: "error", code: "unsupported_request" });
  expect(answer.text).toContain("the rest of the write was applied");
  expect(answer.text).toContain("Permission kinds refused: defaultMode. Keys not applied: other.");
  expect(leaksIn(answer.text)).toEqual([]);
  expect(effortsAsked(answer)).toEqual(["high"]);
});

test("permissions hold though the effort beside them is refused, and the reply and the person are told so", async () => {
  const answer = await answerTo({ permissions: { deny: ["Bash"] }, effortLevel: "zq-level" });
  expect(answer.subtype).toBe("success");
  expect(answer.text).toContain("effortLevel not applied:");
  expect(answer.notices).toEqual([expect.stringContaining('has no "zq-level" effort')]);
  expect(effortsAsked(answer)).toEqual([]);
});

test("an effort alone that agy does not have is refused, whatever unknown key rides along", async () => {
  const answer = await answerTo({ effortLevel: "zq-level", other: 1 });
  expect(answer.subtype).toBe("error");
  expect(answer.text).toContain('has no "zq-level" effort');
});
