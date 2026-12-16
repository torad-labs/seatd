import { expect, test } from "bun:test";
import { letSessionRun, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { JsonValue } from "./acp-json.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A settings write `agy` cannot take is refused whole, and the refusal names what it did not apply: the keys of the
 * write and the kinds of its permissions, never a value, because Desktop writes the reply into its own log.
 */

const SECRET_RULE = "Bash(cat /home/someone/private-notes.txt)";
const SECRET_FOLDER = "/home/someone/secret-folder";
const SECRET_VALUE = "value-that-must-not-be-logged";
const LONG_NAME_LENGTH = 200;
const ODD_KEY = `weird key\n${"x".repeat(LONG_NAME_LENGTH)}`;
const MANY_KEYS = 30;
const REPLY_LIMIT = 600;
const MORE_LEFT_OUT = /and \d+ more/u;

interface Answer {
  readonly subtype: string | undefined;
  readonly text: string;
  readonly code: string | undefined;
}

/** Sends one settings write to a running session and returns what Desktop would read of the reply. */
async function answerTo(settings: JsonValue | undefined): Promise<Answer> {
  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: [], agy });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [agy]), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("write-1", { subtype: "apply_flag_settings", settings }));
  await waitUntil(() => findControlReply(harness.emitted, "write-1") !== undefined, "the write's answer");
  await letSessionRun();
  stdin.end();
  await running;
  const response = recordField(findControlReply(harness.emitted, "write-1"), "response");
  return {
    subtype: stringField(response, "subtype"),
    text: stringField(response, "error") ?? "",
    code: stringField(response, "error_code"),
  };
}

/** Which of the private strings the write carried appear in a reply; none may. */
function leaksIn(text: string): readonly string[] {
  const secrets = [SECRET_RULE, SECRET_FOLDER, SECRET_VALUE, "private-notes", "someone", ODD_KEY];
  return secrets.filter((secret) => text.includes(secret));
}

test("a settings write of other keys is refused by name, and no value is repeated", async () => {
  const answer = await answerTo({ model: SECRET_VALUE, autoMode: { rules: [SECRET_RULE] }, [ODD_KEY]: 1 });
  expect(answer).toMatchObject({ subtype: "error", code: "unsupported_request" });
  expect(answer.text).toStartWith("Unsupported settings; no settings changed.");
  expect(answer.text).toContain("autoMode");
  expect(answer.text).toContain("model");
  expect(answer.text).toContain("weirdkey");
  expect(answer.text.length).toBeLessThan(REPLY_LIMIT);
  expect(leaksIn(answer.text)).toEqual([]);
});

test("a mixed write says nothing was applied, effort included", async () => {
  const answer = await answerTo({ effortLevel: "high", autoMode: { rules: [SECRET_RULE] } });
  expect(answer.text).toStartWith("Unsupported settings; no settings changed.");
  expect(answer.text).toContain("autoMode");
  expect(answer.text).toContain("effortLevel");
  expect(answer.text).toContain("effortLevel included");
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
  ["a settings value that is not an object", SECRET_VALUE, "not an object"],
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

test("a permission kind agy does not take is named by kind, with no rule or folder", async () => {
  const answer = await answerTo({
    permissions: { allow: [SECRET_RULE], additionalDirectories: [SECRET_FOLDER] },
  });
  expect(answer).toMatchObject({ subtype: "error", code: "unsupported_request" });
  expect(answer.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(answer.text).toContain("additionalDirectories, allow");
  expect(answer.text).toContain("kinds");
  expect(leaksIn(answer.text)).toEqual([]);
});

test("a rule agy does not take inside an accepted kind is named by kind, not by rule", async () => {
  const answer = await answerTo({ permissions: { ask: [SECRET_RULE] } });
  expect(answer.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(answer.text).toContain("inside an accepted kind: ask");
  expect(leaksIn(answer.text)).toEqual([]);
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
  const answer = await answerTo({ permissions: SECRET_VALUE });
  expect(answer.text).toStartWith("Unsupported permissions; no settings changed.");
  expect(answer.text).toContain("not an object");
  expect(leaksIn(answer.text)).toEqual([]);
});

test("a write agy takes is still taken", async () => {
  expect((await answerTo({ permissions: { ask: ["mcp__ccd_session__start_session"] } })).subtype).toBe(
    "success",
  );
  expect((await answerTo({ effortLevel: "high" })).subtype).toBe("success");
});
