import { expect, test } from "bun:test";
import { answerTo } from "./_acp-settings-write.ts";
import type { JsonValue } from "./acp-json.types.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";

/*
 * Which settings writes the session takes and which it refuses, as expected values. Each row is the JSON text of the
 * `settings` value, parsed as the wire parses it (so `__proto__` is an own key and a repeated key keeps the last), with
 * `START` standing for the launch tool's name.
 */

type Decision = "taken" | "refused";

const TAKEN: Decision = "taken";
const REFUSED: Decision = "refused";

const EXPECTED_REPLY: Readonly<Record<Decision, Readonly<Record<string, string>>>> = {
  taken: { subtype: "success" },
  refused: { subtype: "error", code: "unsupported_request" },
};

const ROWS: readonly (readonly [string, Decision])[] = [
  // The launch rule and its empty forms.
  ['{"permissions":{"ask":["START"]}}', TAKEN],
  ['{"permissions":{"deny":["START"]}}', TAKEN],
  ['{"permissions":{"ask":["START"],"deny":["START"]}}', TAKEN],
  ['{"permissions":{"ask":["START","START"]}}', TAKEN],
  ['{"permissions":{"ask":[],"deny":[]}}', TAKEN],
  ['{"permissions":{"ask":[]}}', TAKEN],
  ['{"permissions":{}}', TAKEN],
  // Effort alone.
  ['{"effortLevel":"high"}', TAKEN],
  // Duplicate keys: the last one is the write.
  ['{"permissions":{"allow":["Bash"]},"permissions":{"ask":["START"]}}', TAKEN],
  ['{"permissions":{"ask":["START"]},"permissions":{"mode":["Bash"]}}', REFUSED],
  ['{"effortLevel":"high","effortLevel":""}', REFUSED],
  // Shapes that are not a permissions object.
  ['{"permissions":[]}', REFUSED],
  ['{"permissions":null}', REFUSED],
  ['{"permissions":"ask"}', REFUSED],
  ['{"permissions":0}', REFUSED],
  ['{"permissions":{"ask":"START"}}', REFUSED],
  ['{"permissions":{"ask":null}}', REFUSED],
  ['{"permissions":{"ask":{"0":"START"}}}', REFUSED],
  ['{"permissions":{"ask":{"deny":["START"]}}}', REFUSED],
  ['{"permissions":{"ask":[["START"]]}}', REFUSED],
  ['{"permissions":{"ask":[{"rule":"START"}]}}', REFUSED],
  ['{"permissions":{"ask":[null]}}', REFUSED],
  // Kinds that look like ask or deny, or are neither.
  ['{"permissions":{"Ask":["START"]}}', REFUSED],
  ['{"permissions":{"ask ":["START"]}}', REFUSED],
  ['{"permissions":{"DENY":["START"]}}', REFUSED],
  ['{"permissions":{"__proto__":["START"]}}', REFUSED],
  ['{"permissions":{"constructor":["START"]}}', REFUSED],
  // Rules and folder grants (#135); an allow of the launch tool is taken and grants no place.
  ['{"permissions":{"allow":["START"]}}', TAKEN],
  ['{"permissions":{"additionalDirectories":["/a"]}}', TAKEN],
  ['{"permissions":{"ask":["START"],"allow":[]}}', TAKEN],
  [
    '{"permissions":{"allow":["Bash(git status:*)","Read(//a/**)","WebFetch(domain:x.io)"],"deny":["Edit"]}}',
    TAKEN,
  ],
  ['{"permissions":{"additionalDirectories":["a"]}}', REFUSED],
  ['{"permissions":{"allow":["Read(a/**)"]}}', REFUSED],
  ['{"permissions":{"ask":["START"],"defaultMode":"plan"}}', REFUSED],
  // Rules that are not a tool's name, or not one this can read.
  ['{"permissions":{"ask":["START "]}}', REFUSED],
  ['{"permissions":{"ask":[" START"]}}', REFUSED],
  ['{"permissions":{"ask":["START_extra"]}}', TAKEN],
  ['{"permissions":{"ask":["START*"]}}', REFUSED],
  ['{"permissions":{"ask":["mcp__ccd_session__*"]}}', TAKEN],
  ['{"permissions":{"ask":["start_session"]}}', TAKEN],
  ['{"permissions":{"ask":["Bash"]}}', TAKEN],
  ['{"permissions":{"deny":["START","Bash"]}}', TAKEN],
  // Extra top-level keys beside permissions or effort.
  ['{"permissions":{"ask":["START"]},"effortLevel":"high"}', REFUSED],
  ['{"permissions":{"ask":["START"]},"other":1}', REFUSED],
  ['{"permissions":{},"other":1}', REFUSED],
  ['{"effortLevel":"high","other":1}', REFUSED],
  ['{"effortLevel":"high","permissions":{}}', REFUSED],
  // Writes that are neither the launch rule nor an effort alone.
  ["{}", REFUSED],
  ["[]", REFUSED],
  ["null", REFUSED],
  ['"x"', REFUSED],
  ["7", REFUSED],
  ['{"effortLevel":""}', REFUSED],
  ['{"effortLevel":"   "}', REFUSED],
  ['{"effortLevel":5}', REFUSED],
  ['{"effortLevel":null}', REFUSED],
  ['{"effortLevel":["high"]}', REFUSED],
  ['{"EffortLevel":"high"}', REFUSED],
  ['{"model":"x"}', REFUSED],
];

test.each(ROWS)("the write %s is %s", async (text, decision) => {
  const settings: JsonValue = JSON.parse(text.replaceAll("START", START_SESSION));
  const answer = await answerTo(settings);
  expect(answer).toMatchObject(EXPECTED_REPLY[decision]);
});

test("an effort write that is taken reaches agy as its thinking level", async () => {
  const answer = await answerTo({ effortLevel: "high" });
  expect(answer.subtype).toBe("success");
  expect(answer.agyCalls).toContainEqual(
    expect.objectContaining({
      method: "session/set_config_option",
      params: expect.objectContaining({ configId: "thought_level", value: "high" }),
    }),
  );
});

test("a refused write sends nothing to agy", async () => {
  const answer = await answerTo({ effortLevel: "high", other: 1 });
  expect(answer.agyCalls.filter((call) => call.method === "session/set_config_option")).toEqual([]);
});
