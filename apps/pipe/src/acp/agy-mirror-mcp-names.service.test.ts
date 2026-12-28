import { expect, test } from "bun:test";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";
import { syncAgySessionsOnce } from "./agy-mirror.service.ts";
import type { AgyMirrorCursor, AgyMirrorDeps } from "./agy-mirror.types.ts";

/*
 * `--sync-agy` draws a direct `mcp_<server>_<tool>` call as the live session does: as Claude's
 * `mcp__<server>__<tool>`, without `agy`'s `toolSummary`, the server told apart by the servers `agy` knows (its
 * catalog's folders, which `agy` names as it names a server in a call). Before, the mirror wrote `agy`'s raw name,
 * which Desktop does not recognize.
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

/** A step of `agy`'s transcript; a tool call's arguments are JSON-encoded one by one, as `agy` writes them. */
function stepLine(entries: readonly (readonly [string, JsonValue])[]): string {
  return JSON.stringify(wireObject(entries));
}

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
  const user = stepLine([
    ["source", "USER_EXPLICIT"],
    ["type", "USER_INPUT"],
    ["created_at", "2026-11-24T10:00:00Z"],
    ["content", "<USER_REQUEST>\nCheck the preview\n</USER_REQUEST>"],
  ]);
  const planner = stepLine([
    ["source", "MODEL"],
    ["type", "PLANNER_RESPONSE"],
    ["created_at", "2026-11-24T10:00:01Z"],
    ["tool_calls", calls],
  ]);
  return `${user}\n${planner}\n`;
}

function mirrorWorld(log: string): { readonly deps: AgyMirrorDeps; readonly appended: string[] } {
  const appended: string[] = [];
  const cursors = new Map<string, AgyMirrorCursor>();
  let seq = 0;
  const deps: AgyMirrorDeps = {
    version: "2.1.330",
    uuid: () => {
      seq += 1;
      return `m-${seq}`;
    },
    listConversations: () =>
      Promise.resolve([
        {
          conversationId: CONVERSATION_ID,
          title: "",
          stepCount: 2,
          workspaceUris: '["file:///workspace/app"]',
        },
      ]),
    activeOwnedSessionIds: () => Promise.resolve(new Set<string>()),
    isWorkspaceDir: () => Promise.resolve(true),
    listMcpServerNames: () => Promise.resolve(CATALOG_SERVERS),
    readAgyTranscriptSize: () => Promise.resolve(log.length),
    readAgyTranscriptChunk: () => Promise.resolve({ chunk: log.trimEnd(), nextByteOffset: log.length }),
    readMirrorCursor: (id: string) => Promise.resolve(cursors.get(id)),
    writeMirrorCursor: (id: string, cursor: AgyMirrorCursor) => {
      cursors.set(id, cursor);
      return Promise.resolve();
    },
    readClaudeTranscript: () => Promise.resolve(undefined),
    appendClaudeLines: (
      _target: { readonly cwd: string; readonly sessionId: string },
      lines: readonly string[],
    ) => {
      appended.push(...lines);
      return Promise.resolve();
    },
    readSessionMap: () => Promise.resolve(undefined),
    writeSessionMap: () => Promise.resolve(),
  };
  return { deps, appended };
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
  const world = mirrorWorld(agyTranscript());
  await syncAgySessionsOnce(world.deps);
  expect(toolUsesOf(world.appended)).toEqual([
    { name: "mcp__Claude_Browser__navigate", input: { url: "http://127.0.0.1:4323/" } },
    { name: "mcp__ccd_session_mgmt__list_events", input: wireObject([["session_id", "self"]]) },
    { name: "mcp__team-memory__recall", input: { query: "seatd" } },
    { name: "mcp_unknown_tool", input: { toolSummary: "Try it" } },
    { name: UNLISTED, input: wireObject(DELEGATION_LIKE) },
    { name: UNLISTED, input: {} },
  ]);
});
