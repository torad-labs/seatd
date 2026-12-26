import { expect, test } from "bun:test";
import { letSessionRun, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Which settings writes the session takes, whole or in part, and which it refuses, as expected values. Each row is the JSON text of the
 * `settings` value, parsed as the wire parses it (so `__proto__` is an own key and a repeated key keeps the last), with
 * `START` standing for the launch tool's name.
 */

const ACCEPTED = [
  '{"permissions":{"ask":["START"]}}',
  '{"permissions":{"deny":["START"]}}',
  '{"permissions":{"ask":["START"],"deny":["START"]}}',
  '{"permissions":{"ask":["START","START"]}}',
  '{"permissions":{"ask":[],"deny":[]}}',
  '{"permissions":{"ask":[]}}',
  '{"permissions":{}}',
  '{"permissions":{"allow":["START"]}}',
  '{"permissions":{"additionalDirectories":["/a"]}}',
  '{"permissions":{"ask":["START"],"allow":[]}}',
  '{"permissions":{"allow":["Bash(git status:*)","Read(//a/**)","WebFetch(domain:x.io)"],"deny":["Edit"]}}',
  '{"permissions":{"ask":["START_extra"]}}',
  '{"permissions":{"ask":["mcp__ccd_session__*"]}}',
  '{"permissions":{"ask":["start_session"]}}',
  '{"permissions":{"ask":["Bash"]}}',
  '{"permissions":{"deny":["START","Bash"]}}',
  '{"ultracode":false}',
  '{"ultracode":true}',
  '{"permissions":{"allow":["Bash"]},"permissions":{"ask":["START"]}}',
  '{"permissions":{"mode":["Bash"]},"permissions":{"ask":["START"]}}',
];

/** Writes of which one part is not taken: the rest holds, and the reply names that part. */
const TAKEN_IN_PART: readonly (readonly [string, string])[] = [
  ['{"permissions":{"ask":"START"}}', "ask"],
  ['{"permissions":{"ask":null}}', "ask"],
  ['{"permissions":{"ask":{"deny":["START"]}}}', "ask"],
  ['{"permissions":{"ask":[["START"]]}}', "ask"],
  ['{"permissions":{"ask":[null]}}', "ask"],
  ['{"permissions":{"ask":["START "]}}', "ask"],
  ['{"permissions":{"deny":["START*"]}}', "deny"],
  ['{"permissions":{"additionalDirectories":["a"]}}', "additionalDirectories"],
  ['{"permissions":{"allow":["Read(a/**)"]}}', "allow"],
  ['{"permissions":{"ask":["START"]},"other":1}', "other"],
  ['{"permissions":{},"other":1}', "other"],
  ['{"ultracode":false,"outputStyle":"x"}', "outputStyle"],
  ['{"effortLevel":"","ultracode":false}', "effortLevel"],
  ['{"permissions":{"defaultMode":"plan"},"ultracode":false}', "defaultMode"],
];

const REFUSALS: readonly (readonly [string, readonly string[]])[] = [
  [
    "a repeated key takes its last value",
    [
      '{"permissions":{"ask":["START"]},"permissions":{"mode":["Bash"]}}',
      '{"effortLevel":"high","effortLevel":""}',
    ],
  ],
  [
    "permissions must be an object",
    ['{"permissions":[]}', '{"permissions":null}', '{"permissions":"ask"}', '{"permissions":0}'],
  ],
  [
    "permission kind names must match exactly",
    [
      '{"permissions":{"Ask":["START"]}}',
      '{"permissions":{"ask ":["START"]}}',
      '{"permissions":{"DENY":["START"]}}',
      '{"permissions":{"__proto__":["START"]}}',
      '{"permissions":{"constructor":["START"]}}',
      '{"permissions":{"ask":["START"],"defaultMode":"plan"}}',
    ],
  ],
  ["Ultracode must be boolean", ['{"ultracode":"false"}', '{"ultracode":null}']],
  [
    "a settings write needs an object with a recognized key",
    ["{}", "[]", "null", '"x"', "7", '{"EffortLevel":"high"}', '{"model":"x"}'],
  ],
  [
    "an effort must be a nonblank string",
    [
      '{"effortLevel":""}',
      '{"effortLevel":"   "}',
      '{"effortLevel":5}',
      '{"effortLevel":null}',
      '{"effortLevel":["high"]}',
    ],
  ],
];

test("a settings write is taken, or taken but for what its reply names, or refused, and answered once", async () => {
  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: [], agy });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [agy]), stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);

  const writes = [
    ...REFUSALS.flatMap(([rule, inputs]) =>
      inputs.map((text) => ({ rule, text, subtype: "error", code: "unsupported_request", named: undefined })),
    ),
    ...ACCEPTED.map((text) => ({
      rule: "valid scope or Ultracode",
      text,
      subtype: "success",
      code: undefined,
      named: undefined,
    })),
    ...TAKEN_IN_PART.map(([text, named]) => ({
      rule: "taken in part",
      text,
      subtype: "success",
      code: undefined,
      named: expect.stringContaining(named),
    })),
  ];
  const replies: string[] = [];
  for (const [index, { rule, text, subtype, code, named }] of writes.entries()) {
    const id = `write-${index}`;
    const label = `${rule}: ${text}`;
    // Send the original spelling through the session parser, including duplicate keys and __proto__.
    const line = controlLine(id, { subtype: "apply_flag_settings", settings: "INPUT" });
    stdin.pushText(JSON.stringify(line).replace('"INPUT"', text.replaceAll("START", START_SESSION)));
    await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, label);
    const response = recordField(findControlReply(harness.emitted, id), "response");
    const message = recordField(response, "response")?.message;
    expect([response?.subtype, response?.error_code, message], label).toEqual([subtype, code, named]);
    replies.push(id);
  }
  await letSessionRun();
  stdin.end();
  await running;
  expect(
    harness.emitted
      .filter((line) => line.type === "control_response")
      .map((line) => stringField(recordField(line, "response"), "request_id")),
  ).toEqual(["init", ...replies]);
  expect(agy.calls.filter((call) => call.method === "configure")).toEqual([]);
});
