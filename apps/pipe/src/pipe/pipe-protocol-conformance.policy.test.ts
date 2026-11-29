import { describe, expect, test } from "bun:test";
import { checkCorpusContract } from "./pipe-protocol-conformance.policy.ts";
import {
  cliFrameKeyOf,
  compareVersions,
  DEFAULT_VOLATILE_KEYS,
  diffFrameStreams,
  type ProtocolContract,
  parseRecordedCorpus,
} from "./pipe-protocol-corpus.policy.ts";

/*
 * Behavior tests for the protocol conformance validator and frame differ: catches unanswered control
 * requests, unknown subtypes/frame types, CLI version drift beyond baseline, and stream ordering diffs.
 */

const DURATION_A = 120;
const DURATION_B = 480;
const MINI_CONTRACT: ProtocolContract = {
  desktopVersion: "6.28899.6",
  cliVersion: "2.1.330",
  initializeRequestFields: ["hooks", "mcpServers"],
  initializeResponseFields: ["commands", "models", "claude_code_version"],
  appToCliControlRequests: ["initialize", "set_model", "interrupt"],
  cliToAppFrames: [
    "system/init",
    "system/session_state_changed",
    "control_request",
    "control_response",
    "result",
  ],
  cliToAppControlRequests: ["can_use_tool", "hook_callback", "mcp_message", "request_user_dialog"],
  mcpServers: Object.fromEntries([["ccd_turn", ["update_plan", "wrap_up"]]]),
};

function wire(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries(entries);
}

function recordLine(dir: "app->cli" | "cli->app", frame: unknown): string {
  return JSON.stringify({
    ts: "2026-11-24T14:00:00.000Z",
    dir,
    seat: "test-seat",
    hostSession: "local_00000000-0000-0000-0000-000000000001",
    cliSessionId: "cli-1",
    frame,
  });
}

const CLEAN_JSONL = [
  recordLine(
    "app->cli",
    JSON.parse('{"type":"control_request","request_id":"r1","request":{"subtype":"initialize"}}'),
  ),
  recordLine(
    "cli->app",
    JSON.parse(
      '{"type":"control_response","response":{"subtype":"success","request_id":"r1","response":{"claude_code_version":"2.1.330"}}}',
    ),
  ),
  recordLine(
    "cli->app",
    JSON.parse(
      '{"type":"control_request","request_id":"c1","request":{"subtype":"can_use_tool","tool_name":"Bash"}}',
    ),
  ),
  recordLine(
    "app->cli",
    JSON.parse(
      '{"type":"control_response","response":{"subtype":"success","request_id":"c1","response":{"behavior":"allow"}}}',
    ),
  ),
].join("\n");

describe("protocol contract validation (balanced corpus)", () => {
  test("reports zero findings when every request is answered and every frame is mapped", () => {
    const report = checkCorpusContract(parseRecordedCorpus(CLEAN_JSONL), MINI_CONTRACT);
    expect(report.missingAppResponses).toEqual([]);
    expect(report.missingCliResponses).toEqual([]);
    expect(report.unknownAppSubtypes).toEqual([]);
    expect(report.unknownCliFrames).toEqual([]);
    expect(report.unknownCliSubtypes).toEqual([]);
    expect(report.versionWarnings).toEqual([]);
  });
});

describe("protocol contract validation (drift detection)", () => {
  test("catches missing responses, unknown frames, unmapped subtypes, and newer CLI versions", () => {
    const driftingJsonl = [
      recordLine(
        "app->cli",
        wire([
          ["type", "control_request"],
          ["request_id", "r2"],
          ["request", { subtype: "brand_new_op" }],
        ]),
      ),
      recordLine(
        "cli->app",
        wire([
          ["type", "system"],
          ["subtype", "future_event"],
          ["claude_code_version", "2.2.0"],
        ]),
      ),
      recordLine(
        "cli->app",
        wire([
          ["type", "control_request"],
          ["request_id", "c2"],
          ["request", { subtype: "unmapped_cli_ask" }],
        ]),
      ),
    ].join("\n");

    const report = checkCorpusContract(parseRecordedCorpus(driftingJsonl), MINI_CONTRACT);
    expect(report.missingAppResponses).toEqual(["r2:brand_new_op"]);
    expect(report.missingCliResponses).toEqual(["c2:unmapped_cli_ask"]);
    expect(report.unknownAppSubtypes).toEqual(["brand_new_op"]);
    expect(report.unknownCliFrames).toEqual(["system/future_event"]);
    expect(report.unknownCliSubtypes).toEqual(["unmapped_cli_ask"]);
    expect(report.versionWarnings).toHaveLength(1);
  });
});

describe("protocol frame diffing", () => {
  test("diffs frame streams accurately and ignores configured volatile fields when requested", () => {
    const expected = [
      { type: "system", subtype: "session_state_changed", state: "running", uuid: "u-1" },
      wire([
        ["type", "result"],
        ["subtype", "success"],
        ["is_error", false],
        ["duration_ms", DURATION_A],
      ]),
    ];
    const actualSame = [
      { type: "system", subtype: "session_state_changed", state: "running", uuid: "u-99" },
      wire([
        ["type", "result"],
        ["subtype", "success"],
        ["is_error", false],
        ["duration_ms", DURATION_B],
      ]),
    ];
    const actualReordered = [actualSame[1], actualSame[0]];

    expect(diffFrameStreams(expected, actualSame, { volatileKeys: DEFAULT_VOLATILE_KEYS })).toEqual([]);
    expect(diffFrameStreams(expected, actualReordered, { volatileKeys: DEFAULT_VOLATILE_KEYS })).toHaveLength(
      2,
    );
    expect(cliFrameKeyOf({ type: "system", subtype: "init" })).toBe("system/init");
    expect(compareVersions("2.1.331", "2.1.330")).toBe(1);
    expect(compareVersions("2.1.330", "2.1.330")).toBe(0);
  });
});
