import { CALLER_ENV } from "./_pipe-scene.ts";
import { isRecord, stringField } from "./pipe-protocol-corpus.policy.ts";

/*
 * Pure wire-frame and launch-argument builders for `pipe-launch-conformance.integration.test.ts`.
 */

const DESKTOP_SESSION = "local_22222222-3333-4444-8555-666666666666";
const SESSION_ID = "cfb182dd-1111-4222-8333-444444444444";
const PLAIN_MODEL = "claude-sonnet-4-6";
const TRANSLATOR_MODEL = "claude-antigravity--gem-4-neon";

const VALUE_OVERRIDES: Readonly<Record<string, string>> = {
  "--output-format": "stream-json",
  "--input-format": "stream-json",
  "--permission-prompt-tool": "stdio",
  "--session-id": SESSION_ID,
  "--model": PLAIN_MODEL,
  "--permission-mode": "bypassPermissions",
  "--setting-sources": "user,project,local",
  "--managed-settings": '{"deniedMcpServers":[]}',
  "--settings": '{"fastMode":false,"autoMode":true}',
  "--add-dir": "/workspace/first",
};

const LAUNCH_ENV: Readonly<Record<string, string>> = Object.fromEntries([
  ...Object.entries(CALLER_ENV),
  ["CLAUDE_CODE_ENTRYPOINT", "claude-desktop-3p"],
  ["CLAUDE_CODE_HOST_SESSION_ID", DESKTOP_SESSION],
  ["CLAUDE_CODE_HOST_AUTH_ENV_VAR", "SPLICE_DOOR_TOKEN"],
  ["ANTHROPIC_BASE_URL", "http://127.0.0.1:3096/door"],
  ["CLAUDE_CODE_FUTURE_ENV", "1"],
  ["SEATD_SEAT_TOKEN", "caller-authority-must-not-leak"],
  ["TORAD_SEAT_TOKEN", "legacy-authority-must-not-leak"],
]);

function buildLaunchArgs(valueFlags: readonly string[], booleanFlags: readonly string[]): readonly string[] {
  const args: string[] = [];
  for (const flag of valueFlags) {
    if (flag !== "--resume") {
      args.push(flag, VALUE_OVERRIDES[flag] ?? `val-${flag.slice(2)}`);
    }
  }
  args.push("--add-dir", "/workspace/second");
  for (const flag of booleanFlags) {
    args.push(flag);
  }
  args.push("--future-desktop-value=alpha", "--future-desktop-flag");
  return args;
}

function switchedPlainArgsOf(initialArgs: readonly string[], model: string): readonly string[] {
  const mapped: string[] = [];
  for (let index = 0; index < initialArgs.length; index += 1) {
    const arg = initialArgs[index] ?? "";
    if (arg === "--session-id") {
      mapped.push(`--resume=${SESSION_ID}`);
      index += 1;
    } else if (arg === "--model") {
      mapped.push("--model", model);
      index += 1;
    } else {
      mapped.push(arg);
    }
  }
  return mapped;
}

function controlRequestLine(requestId: string, request: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(
    Object.fromEntries([
      ["type", "control_request"],
      ["request_id", requestId],
      ["request", request],
    ]),
  );
}

function buildInitializeLine(fields: readonly string[]): string {
  const request: Record<string, unknown> = {
    subtype: "initialize",
    futureInitializeField: { enabled: true },
  };
  for (const field of fields) {
    request[field] = `sample-${field}`;
  }
  return controlRequestLine("init-full", request);
}

function mcpCallLine(requestId: string, serverName: string, toolName: string, args: unknown): string {
  return controlRequestLine(
    requestId,
    Object.fromEntries([
      ["subtype", "mcp_message"],
      ["server_name", serverName],
      [
        "message",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } },
      ],
    ]),
  );
}

function mcpReplyLine(requestId: string, text: string): string {
  return JSON.stringify(
    Object.fromEntries([
      ["type", "control_response"],
      [
        "response",
        Object.fromEntries([
          ["subtype", "success"],
          ["request_id", requestId],
          [
            "response",
            Object.fromEntries([
              ["mcp_response", { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }] } }],
            ]),
          ],
        ]),
      ],
    ]),
  );
}

function requestIdInJson(raw: string | undefined): string {
  const parsed: unknown = JSON.parse(raw ?? "{}");
  if (isRecord(parsed)) {
    return stringField(parsed, "request_id") ?? "";
  }
  return "";
}

export {
  buildInitializeLine,
  buildLaunchArgs,
  controlRequestLine,
  DESKTOP_SESSION,
  LAUNCH_ENV,
  mcpCallLine,
  mcpReplyLine,
  PLAIN_MODEL,
  requestIdInJson,
  SESSION_ID,
  switchedPlainArgsOf,
  TRANSLATOR_MODEL,
};
