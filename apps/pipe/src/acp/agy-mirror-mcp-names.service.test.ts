import { expect, test } from "bun:test";
import { createMirrorWorld, stepLine, userLine } from "./_agy-mirror-world.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";
import { syncAgySessionsOnce } from "./agy-mirror.service.ts";

/*
 * `--sync-agy` draws a direct `mcp_<server>_<tool>` call as the live session does: as Claude's
 * `mcp__<server>__<tool>`, without `agy`'s `toolSummary`, the server told apart by the servers `agy` knows (its
 * catalog's folders, which `agy` names as it names a server in a call). Desktop does not recognize
 * `agy`'s raw name.
 */

const CONVERSATION_ID = "agy-mcp-1";
/** `agy`'s catalog folders: `Claude Browser` is `Claude_Browser` there, and `ccd_session` is a prefix of another. */
const CATALOG_SERVERS = ["Claude_Browser", "ccd_session", "ccd_session_mgmt", "ccd_turn", "team-memory"];
const UNLISTED = "mcp_unlisted_render_caption";
/** An unlisted tool's own arguments that happen to look like `invoke_subagent`'s: never mirrored as a `Task`. */
const DELEGATION_LIKE: readonly (readonly [string, string])[] = [
  ["Prompt", "x"],
  ["Role", "caption"],
  ["toolSummary", "r"],
  ["extra", "k"],
];

/** A tool call's arguments are JSON-encoded one by one, as `agy` writes them. */
function callOf(name: string, args: readonly (readonly [string, string])[]): JsonRecord {
  return { name, args: wireObject(args.map(([key, value]) => [key, JSON.stringify(value)])) };
}

function agyTranscript(): string {
  const calls = [
    callOf("mcp_Claude_Browser_navigate", [
      ["url", "http://127.0.0.1:4323/"],
      ["toolSummary", "Open the preview"],
    ]),
    callOf("mcp_ccd_session_mgmt_list_events", [
      ["session_id", "self"],
      ["toolSummary", "Read events"],
    ]),
    callOf("mcp_team-memory_recall", [
      ["query", "seatd"],
      ["toolSummary", "Recall seatd"],
    ]),
    callOf("mcp_unknown_tool", [["toolSummary", "Try it"]]),
    callOf(UNLISTED, DELEGATION_LIKE),
    callOf(UNLISTED, []),
  ];
  const user = userLine("Check the preview", "2026-11-24T10:00:00Z");
  const planner = stepLine([
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["created_at", "2026-11-24T10:00:01Z"],
    ["tool_calls", calls],
  ]);
  return `${user}${planner}`;
}

function toolUsesOf(lines: readonly string[]): readonly JsonRecord[] {
  return lines
    .map((line): unknown => JSON.parse(line))
    .filter(isJsonRecord)
    .flatMap((record) => arrayField(recordField(record, "message"), "content").filter(isJsonRecord))
    .filter((block) => block.type === "tool_use")
    .map((block) =>
      wireObject([
        ["name", block.name],
        ["input", block.input],
      ]),
    );
}

test("mirrored direct MCP calls carry Claude's names without agy's summary; an unknown server keeps agy's", async () => {
  const world = createMirrorWorld({
    conversations: [
      {
        conversationId: CONVERSATION_ID,
        title: "",
        stepCount: 2,
        workspaceUris: '["file:///workspace/app"]',
      },
    ],
    agyLogs: new Map([[CONVERSATION_ID, agyTranscript()]]),
  });
  await syncAgySessionsOnce({
    ...world.deps,
    listMcpServerNames: () => Promise.resolve(CATALOG_SERVERS),
  });
  const mirrored = (world.claudeLogs.get(CONVERSATION_ID) ?? "").trim().split("\n");
  expect(toolUsesOf(mirrored)).toEqual([
    { name: "mcp__Claude_Browser__navigate", input: { url: "http://127.0.0.1:4323/" } },
    { name: "mcp__ccd_session_mgmt__list_events", input: wireObject([["session_id", "self"]]) },
    { name: "mcp__team-memory__recall", input: { query: "seatd" } },
    { name: "mcp_unknown_tool", input: { toolSummary: "Try it" } },
    { name: UNLISTED, input: wireObject(DELEGATION_LIKE) },
    { name: UNLISTED, input: {} },
  ]);
});
