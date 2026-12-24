import { expect, test } from "bun:test";
import { controlLine, createLineStream, createSessionHarness } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeSubagentWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * A subagent's progress draws its direct `mcp_<server>_<tool>` calls as the live session draws its own: as
 * `mcp__<server>__<tool>`, without `agy`'s `toolSummary`, the server told apart by the session's own server names.
 * Before, Desktop was shown `agy`'s raw name, which it does not recognize. An `mcp_` name no server explains keeps
 * `agy`'s name and arguments in both: arguments that look like a subagent's start no task, and none gain a description.
 */

const TASK_ID = "sub-1";
const UNLISTED = "mcp_unlisted_render_caption";
/** An unlisted tool's own arguments that happen to look like `invoke_subagent`'s. */
const DELEGATION_LIKE: readonly (readonly [string, string])[] = [
  ["Prompt", "x"],
  ["Role", "caption"],
  ["toolSummary", "r"],
  ["extra", "k"],
];

function unlistedCall(toolCallId: string, args: readonly (readonly [string, string])[]): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId,
    name: UNLISTED,
    title: "fixture",
    kind: "other",
    rawInput: wireObject(args),
  });
}

function subagentAgy(): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      self.emit(
        updateOf({
          sessionUpdate: "tool_call",
          toolCallId: TASK_ID,
          name: "invoke_subagent",
          title: "Researcher",
          kind: "other",
          rawInput: wireObject([
            ["Prompt", "Look around"],
            ["Role", "Researcher"],
          ]),
        }),
      );
      self.emit(unlistedCall("live-unlisted-1", DELEGATION_LIKE));
      self.emit(unlistedCall("live-unlisted-2", []));
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

/** A planner step of the subagent's transcript, its arguments JSON-encoded one by one as `agy` writes them. */
function plannerLine(calls: readonly (readonly [string, readonly (readonly [string, string])[]])[]): string {
  const toolCalls = calls.map(([name, args]) => ({
    name,
    args: wireObject(args.map(([key, value]) => [key, JSON.stringify(value)])),
  }));
  return JSON.stringify(
    wireObject([
      ["type", "PLANNER_RESPONSE"],
      ["tool_calls", toolCalls],
    ]),
  );
}

/** The tool uses of the assistant frames under `parentToolUseId`, the main thread's when it is null. */
function toolUsesUnder(
  emitted: readonly JsonRecord[],
  parentToolUseId: string | null,
): readonly JsonRecord[] {
  return emitted
    .filter((line) => line.type === "assistant" && line.parent_tool_use_id === parentToolUseId)
    .flatMap((line) => arrayField(recordField(line, "message"), "content").filter(isJsonRecord))
    .map((block) =>
      wireObject([
        ["name", block.name],
        ["input", block.input],
      ]),
    );
}

function subagentFramesOf(emitted: readonly JsonRecord[]): {
  readonly toolUses: readonly JsonRecord[];
  readonly summaries: readonly (string | undefined)[];
} {
  const toolUses = toolUsesUnder(emitted, TASK_ID);
  const summaries = emitted
    .filter((line) => line.subtype === "task_progress" && stringField(line, "tool_use_id") === TASK_ID)
    .map((line) => stringField(line, "summary"));
  return { toolUses, summaries };
}

/** The subagent's step: a direct call to each kind of server the session has, and one to a server it lacks. */
const SUBAGENT_STEP = plannerLine([
  [
    "mcp_Claude_Browser_navigate",
    [
      ["url", "http://127.0.0.1:4323/"],
      ["toolSummary", "Open the preview"],
    ],
  ],
  [
    "mcp_ccd_session_mgmt_get_session",
    [
      ["session_id", "self"],
      ["toolSummary", "Inspect this session"],
    ],
  ],
  [
    "mcp_team-memory_recall",
    [
      ["query", "seatd"],
      ["toolSummary", "Recall seatd"],
    ],
  ],
  [
    "mcp_splice-peers_send_peer_message",
    [
      ["to", "splice-lead"],
      ["text", "Ready"],
      ["toolSummary", "Send peer message"],
    ],
  ],
  ["mcp_unknown_server_tool", [["toolSummary", "Try it"]]],
]);
const UNLISTED_STEP = plannerLine([
  [UNLISTED, DELEGATION_LIKE],
  [UNLISTED, []],
]);

/** A session Desktop hands its servers, whose subagent's transcript then gets `step`: what the session emitted. */
async function emittedForSubagentStep(step: string): Promise<readonly JsonRecord[]> {
  const subWatch = createFakeSubagentWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: subagentAgy(),
    subagentWatch: subWatch.port,
    ownMcpServers: [{ name: "splice-peers", transport: "stdio", isDisabled: false }],
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["Claude Browser", "ccd_session", "ccd_session_mgmt"],
      mcpServers: wireObject([["team-memory", { type: "http", url: "https://brain.example.test/mcp" }]]),
    }),
  );
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Research" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  subWatch.transcript(TASK_ID, step);
  stdin.end();
  await running;
  return harness.emitted;
}

test("a subagent's direct MCP calls are drawn under Claude's names, an unknown server's left as agy named it", async () => {
  const { toolUses, summaries } = subagentFramesOf(
    await emittedForSubagentStep(`${SUBAGENT_STEP}\n${UNLISTED_STEP}`),
  );
  expect(toolUses).toEqual([
    { name: "mcp__Claude_Browser__navigate", input: { url: "http://127.0.0.1:4323/" } },
    { name: "mcp__ccd_session_mgmt__get_session", input: wireObject([["session_id", "self"]]) },
    { name: "mcp__team-memory__recall", input: { query: "seatd" } },
    { name: "mcp__splice-peers__send_peer_message", input: { to: "splice-lead", text: "Ready" } },
    { name: "mcp_unknown_server_tool", input: { toolSummary: "Try it" } },
    { name: UNLISTED, input: wireObject(DELEGATION_LIKE) },
    { name: UNLISTED, input: {} },
  ]);
  expect(summaries).toEqual([
    "Open the preview · Inspect this session · mcp__team-memory__recall seatd · Send peer message · mcp_unknown_server_tool",
    `${UNLISTED} · ${UNLISTED}`,
  ]);
});

test("a live mcp_ call no server explains keeps agy's name and arguments and starts no task", async () => {
  const emitted = await emittedForSubagentStep("");
  const unlisted = toolUsesUnder(emitted, null).filter((block) => block.name === UNLISTED);
  expect(unlisted).toEqual([
    { name: UNLISTED, input: wireObject(DELEGATION_LIKE) },
    { name: UNLISTED, input: {} },
  ]);
  const started = emitted.filter((line) => line.subtype === "task_started").map((line) => line.tool_use_id);
  expect(started).toEqual([TASK_ID]);
});
