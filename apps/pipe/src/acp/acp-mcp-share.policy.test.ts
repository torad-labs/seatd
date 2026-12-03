import { expect, test } from "bun:test";
import { EMPTY_SHARE, parseMcpShare, shareOfServer } from "./acp-mcp-share.policy.ts";

/*
 * The MCP share is the person's file: which servers a session keeps from the agent and which external HTTP servers
 * it routes through its bridge. It no longer chooses which tools the agent sees or how much of each.
 */

test("with no share file nothing is off and nothing is routed", () => {
  expect(parseMcpShare(undefined)).toEqual({ share: EMPTY_SHARE, warnings: [] });
  expect(shareOfServer(EMPTY_SHARE, "ccd_session")).toEqual({ isOff: false });
});

test("a share file keeps a server off or routes it, by its exact name or the name agy's catalog gives it", () => {
  const { share, warnings } = parseMcpShare(
    '{"servers": {"ast-grep": {"off": true}, "Desktop_Commander": {"off": true}, "exa": {"bridgeHttp": true}}}',
  );

  expect(warnings).toEqual([]);
  expect(shareOfServer(share, "ast-grep").isOff).toBe(true);
  expect(shareOfServer(share, "Desktop Commander").isOff).toBe(true);
  expect(shareOfServer(share, "exa")).toEqual({ isOff: false, isHttpBridged: true });
  expect(shareOfServer(share, "ccd_turn")).toEqual({ isOff: false });
});

test("a key that once rationed tools is said to do nothing, and the rest of the file still holds", () => {
  const { share, warnings } = parseMcpShare(
    '{"toolBytes": 500, "servers": {"ccd_session": {"eager": ["start_session"], "guide": "x", "dispatcher": true, "off": true}}}',
  );

  expect(warnings).toEqual([
    "toolBytes no longer does anything: every tool reaches the agent whole",
    "servers.ccd_session.eager no longer does anything: every tool reaches the agent whole",
    "servers.ccd_session.guide no longer does anything: every tool reaches the agent whole",
    "servers.ccd_session.dispatcher no longer does anything: every tool reaches the agent whole",
  ]);
  expect(shareOfServer(share, "ccd_session").isOff).toBe(true);
});

test("unknown keys and unusable values are reported and change nothing", () => {
  const { share, warnings } = parseMcpShare(
    '{"budget": 1, "servers": {"ccd_turn": {"off": "yes", "priority": 1}, "ccd_view": []}}',
  );

  expect(warnings).toEqual([
    "unknown key budget is ignored",
    "unknown key servers.ccd_turn.priority is ignored",
    "servers.ccd_view must be an object",
  ]);
  expect(shareOfServer(share, "ccd_turn")).toEqual({ isOff: false });
  expect(shareOfServer(share, "ccd_view")).toEqual({ isOff: false });
});

test("a share file that is not a JSON object changes nothing and says so", () => {
  expect(parseMcpShare("{ not json")).toEqual({
    share: EMPTY_SHARE,
    warnings: ["the MCP share file is not JSON and is ignored"],
  });
  expect(parseMcpShare("[]")).toEqual({
    share: EMPTY_SHARE,
    warnings: ["the MCP share file is not an object and is ignored"],
  });
});
