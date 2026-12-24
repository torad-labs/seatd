import { expect, test } from "bun:test";
import { letSessionRun, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Which settings writes the session takes and which it refuses, as expected values. Each row is the JSON text of the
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
    "permission rules must be lists of strings",
    [
      '{"permissions":{"ask":"START"}}',
      '{"permissions":{"ask":null}}',
      '{"permissions":{"ask":{"0":"START"}}}',
      '{"permissions":{"ask":{"deny":["START"]}}}',
      '{"permissions":{"ask":[["START"]]}}',
      '{"permissions":{"ask":[{"rule":"START"}]}}',
      '{"permissions":{"ask":[null]}}',
    ],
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
  [
    "relative paths cannot grant access",
    ['{"permissions":{"additionalDirectories":["a"]}}', '{"permissions":{"allow":["Read(a/**)"]}}'],
  ],
  [
    "a tool rule cannot have surrounding space or a partial wildcard",
    [
      '{"permissions":{"ask":["START "]}}',
      '{"permissions":{"ask":[" START"]}}',
      '{"permissions":{"ask":["START*"]}}',
    ],
  ],
  [
    "Ultracode must be boolean and cannot excuse an unusable effort",
    [
      '{"ultracode":"false"}',
      '{"ultracode":null}',
      '{"effortLevel":"high","ultracode":0}',
      '{"effortLevel":"","ultracode":false}',
      '{"effortLevel":5,"ultracode":false}',
    ],
  ],
  [
    "permission and effort writes cannot be mixed with other settings",
    [
      '{"permissions":{"ask":["START"]},"effortLevel":"high"}',
      '{"permissions":{"ask":["START"]},"other":1}',
      '{"permissions":{},"other":1}',
      '{"effortLevel":"high","other":1}',
      '{"effortLevel":"high","permissions":{}}',
      '{"effortLevel":"high","ultracode":false,"other":1}',
      '{"effortLevel":"high","ultracode":false,"outputStyle":"x"}',
      '{"permissions":{"ask":["START"]},"ultracode":false}',
    ],
  ],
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

test("local settings writes are accepted or refused whole, once each, without changing agy's configuration", async () => {
  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: [], agy });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [agy]), stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);

  const writes = [
    ...REFUSALS.flatMap(([rule, inputs]) =>
      inputs.map((text) => ({ rule, text, subtype: "error", code: "unsupported_request" })),
    ),
    ...ACCEPTED.map((text) => ({
      rule: "valid scope or Ultracode",
      text,
      subtype: "success",
      code: undefined,
    })),
  ];
  const replies: string[] = [];
  for (const [index, { rule, text, subtype, code }] of writes.entries()) {
    const id = `write-${index}`;
    const label = `${rule}: ${text}`;
    // Send the original spelling through the session parser, including duplicate keys and __proto__.
    const line = controlLine(id, { subtype: "apply_flag_settings", settings: "INPUT" });
    stdin.pushText(JSON.stringify(line).replace('"INPUT"', text.replaceAll("START", START_SESSION)));
    await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, label);
    const response = recordField(findControlReply(harness.emitted, id), "response");
    expect([response?.subtype, response?.error_code], label).toEqual([subtype, code]);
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
