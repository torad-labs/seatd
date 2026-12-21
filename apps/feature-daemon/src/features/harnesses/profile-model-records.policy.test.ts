import { expect, test } from "bun:test";
import { CLAUDE_CODE_PROFILE } from "./claude-code.policy.ts";
import { parseConfiguredProfiles } from "./configured-profile.policy.ts";

/*
 * `status.transcript.model` says what a seat's transcript tells of its model's output, as profile data: which records
 * move the start of the model's silence, the first matching rule deciding, and which start and end the program's tool
 * uses, in the record grammar `pipeInbox.records` uses. A program's new record shape needs a profile override, never
 * a release.
 */

const SINCE = [
  { isProgress: false, match: { kind: "reply", failed: true } },
  { isProgress: true, match: { kind: "reply" } },
];
const STARTED = { match: { kind: "call" }, each: "items", where: { type: "tool" }, field: "id" };
const ENDED = { match: { kind: "result" }, field: "callId" };
const ACTIVITY = { timestamp: "at", rules: [{ state: "working", match: { kind: "call" } }] };

function parsedModel(model: unknown): ReturnType<typeof parseConfiguredProfiles> {
  return parseConfiguredProfiles(
    JSON.stringify([
      { provider: "quill", executable: "quill", status: { transcript: { ...ACTIVITY, model } } },
    ]),
  );
}

test("a profile's model records are read, and an unknown key in them warns and is ignored", () => {
  const parsed = parsedModel({
    since: [{ ...SINCE[0], future: 1 }, SINCE[1]],
    tools: { started: [{ ...STARTED, later: 1 }], ended: [ENDED] },
    soon: true,
  });
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const [profile] = parsed.value;
  expect(profile?.status?.transcript?.model).toEqual({
    since: SINCE,
    tools: { started: [STARTED], ended: [ENDED] },
  });
  expect(profile?.warnings).toEqual([
    "status.transcript.model has an unknown key 'soon'; ignored",
    "status.transcript.model.since[] has an unknown key 'future'; ignored",
    "status.transcript.model.tools.started[] has an unknown key 'later'; ignored",
  ]);
});

test("a transcript without model records reads its lifecycle alone", () => {
  const parsed = parsedModel(undefined);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  expect(parsed.value[0]?.status?.transcript?.model).toBeUndefined();
});

test("malformed model records are refused, not read as a model that never falls silent", () => {
  const tools = { started: [STARTED], ended: [ENDED] };
  for (const model of [
    "every record",
    { since: SINCE },
    { tools },
    { since: SINCE[0], tools },
    { since: [{ isProgress: "yes", match: { kind: "reply" } }], tools },
    { since: [{ isProgress: true, match: {} }], tools },
    { since: [{ isProgress: true, match: { kind: 1 } }], tools },
    { since: SINCE, tools: { started: [STARTED] } },
    { since: SINCE, tools: { started: [{ match: { kind: "call" } }], ended: [ENDED] } },
  ]) {
    expect(parsedModel(model).ok).toBe(false);
  }
});

test("Claude Code's profile: the model's output moves the silence's start, its API errors do not, and every tool use is named", () => {
  expect(CLAUDE_CODE_PROFILE.status?.transcript?.model).toEqual({
    since: [
      { isProgress: false, match: { type: "assistant", isApiErrorMessage: true } },
      { isProgress: true, match: { type: "assistant" } },
      { isProgress: true, match: { type: "user" } },
    ],
    tools: {
      started: [
        { match: { type: "assistant" }, each: "message.content", where: { type: "tool_use" }, field: "id" },
      ],
      ended: [
        {
          match: { type: "user" },
          each: "message.content",
          where: { type: "tool_result" },
          field: "tool_use_id",
        },
      ],
      inMessage: [{ match: { type: "assistant" }, field: "message.id" }],
    },
  });
});
