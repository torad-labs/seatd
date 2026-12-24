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
const OMITTED = /agy takes|high|key30/u;

/** Which of the private strings the write carried appear in a reply; none may. */
function leaksIn(text: string): readonly string[] {
  const carried = [RULE_TEXT, FOLDER_PATH, SETTING_VALUE, "zq-notes", "zq-owner", ODD_KEY];
  return carried.filter((part) => text.includes(part));
}

test("a settings refusal lists only sanitized keys, distinguishing missing, malformed, empty and mixed writes", async () => {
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
    [
      "mixed effort",
      { effortLevel: "high", autoMode: { rules: [RULE_TEXT] } },
      ["autoMode", "effortLevel included", "effortLevel is passed alone or with ultracode beside it"],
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

test("permission refusals distinguish the kind, its contents and adjacent keys without echoing private values", async () => {
  const permissions = { allow: [RULE_TEXT], additionalDirectories: [FOLDER_PATH] };
  const accepted = await answerTo({ permissions });
  expect(accepted.subtype).toBe("success");
  expect(leaksIn(accepted.text)).toEqual([]);

  const writes = [
    [
      { permissions: { ...permissions, defaultMode: SETTING_VALUE } },
      "Permission kinds refused: defaultMode.",
    ],
    [
      {
        permissions: {
          ask: ["Read(./zq-owner/zq-notes.txt)"],
          additionalDirectories: ["zq-owner/zq-folder"],
        },
      },
      "inside an accepted kind: additionalDirectories, ask",
    ],
    [{ permissions: { deny: [] }, effortLevel: "high", [ODD_KEY]: 1 }, "none applied: effortLevel"],
    [{ permissions: SETTING_VALUE }, "permissions was not an object"],
  ] as const;
  for (const [write, words] of writes) {
    const answer = await answerTo(write);
    expect(answer, words).toMatchObject({ subtype: "error", code: "unsupported_request" });
    expect(answer.text, words).toStartWith("Unsupported permissions; no settings changed.");
    expect(answer.text, words).toContain(words);
    expect(answer.text, words).not.toContain("high");
    expect(leaksIn(answer.text), words).toEqual([]);
    expect(
      answer.agyCalls.filter((call) => call.method === "session/set_config_option"),
      words,
    ).toEqual([]);
  }
});
