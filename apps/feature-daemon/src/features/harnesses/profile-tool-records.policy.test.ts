import { expect, test } from "bun:test";
import { CLAUDE_CODE_PROFILE } from "./claude-code.policy.ts";
import { parseConfiguredProfiles } from "./configured-profile.policy.ts";

/*
 * `status.tools` names the transcript records that start and end a program's tool uses, in the record grammar
 * `pipeInbox.records` uses, so who a silent turn waits on is profile data: a program's new record shape needs a
 * profile override, never a release.
 */

const STARTED = { match: { kind: "call" }, each: "items", where: { type: "tool" }, field: "id" };
const ENDED = { match: { kind: "reply" }, field: "callId" };

function parsedTools(tools: unknown): ReturnType<typeof parseConfiguredProfiles> {
  return parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", status: { tools } }]),
  );
}

test("a profile's tool records are read, and an unknown key in them warns and is ignored", () => {
  const parsed = parsedTools({ started: [{ ...STARTED, future: 1 }], ended: [ENDED], later: true });
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const [profile] = parsed.value;
  expect(profile?.status?.tools).toEqual({ started: [STARTED], ended: [ENDED] });
  expect(profile?.warnings).toEqual([
    "status.tools has an unknown key 'later'; ignored",
    "status.tools.started[] has an unknown key 'future'; ignored",
  ]);
});

test("malformed tool records are refused, not read as no tool ever open", () => {
  for (const tools of [
    "every tool",
    { started: [STARTED] },
    { started: STARTED, ended: [ENDED] },
    { started: [{ match: { kind: "call" } }], ended: [ENDED] },
    { started: [{ ...STARTED, where: undefined }], ended: [ENDED] },
    { started: [STARTED], ended: [{ match: { kind: 1 }, field: "callId" }] },
  ]) {
    expect(parsedTools(tools).ok).toBe(false);
  }
});

test("Claude Code's profile names every tool use the assistant starts and every result that ends one", () => {
  expect(CLAUDE_CODE_PROFILE.status?.tools).toEqual({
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
  });
});
