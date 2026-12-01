import { expect, test } from "bun:test";
import {
  gatewayAuthHeadersOf,
  gatewayModelsNoteForServer,
  gatewayModelsNoteOf,
  gatewayModelsUrlOf,
  parseGatewayModelIds,
} from "./acp-gateway-models.policy.ts";

function modelsUrlFor(baseUrl: string): string | undefined {
  return gatewayModelsUrlOf(Object.fromEntries([["ANTHROPIC_BASE_URL", baseUrl]]));
}

/** `http://user:secret@<host>`: a URL carrying a user name and password, built so no credential is a literal. */
function withPasswordAt(hostAndPath: string): string {
  const url = new URL(`http://${hostAndPath}`);
  url.username = "user";
  url.password = "secret";
  return url.href;
}

test("a loopback gateway's /v1/models URL is derived from ANTHROPIC_BASE_URL", () => {
  expect(modelsUrlFor("http://127.0.0.1:3096/door/")).toBe("http://127.0.0.1:3096/door/v1/models");
  expect(modelsUrlFor(" http://127.0.0.1:3096/door?q=1#frag ")).toBe("http://127.0.0.1:3096/door/v1/models");
  expect(modelsUrlFor("http://localhost:3096")).toBe("http://localhost:3096/v1/models");
  expect(modelsUrlFor("http://LOCALHOST:1/")).toBe("http://localhost:1/v1/models");
  expect(modelsUrlFor("https://localhost/door")).toBe("https://localhost/door/v1/models");
  expect(modelsUrlFor("http://[::1]:3096/door")).toBe("http://[::1]:3096/door/v1/models");
});

test("no URL, so no key is sent, unless ANTHROPIC_BASE_URL is plain HTTP(S) to the loopback", () => {
  for (const refused of [
    "http://127.0.0.1.evil.com:3096/door",
    "http://localhost.evil.com/",
    "http://localhost@evil.com/",
    "http://127.0.0.1@evil.com/",
    withPasswordAt("127.0.0.1:3096/door"),
    "http://user@localhost/",
    "http://evil.com#@127.0.0.1",
    "http://evil.com?@127.0.0.1",
    "https://api.anthropic.com",
    "https://gateway.example.com/door",
    "http://10.0.0.5:3096/door",
    "ftp://127.0.0.1/",
    "ws://localhost:3096/",
    "file:///127.0.0.1",
    "127.0.0.1:3096",
    "not-a-url",
    "",
  ]) {
    expect({ refused, url: modelsUrlFor(refused) }).toEqual({ refused, url: undefined });
  }
  expect(gatewayModelsUrlOf({})).toBeUndefined();
});

test("auth headers come from the gateway token variables alone", () => {
  expect(gatewayAuthHeadersOf(Object.fromEntries([["ANTHROPIC_AUTH_TOKEN", "secret-key"]]))).toEqual({
    authorization: "Bearer secret-key",
    "x-api-key": "secret-key",
  });
  expect(gatewayAuthHeadersOf(Object.fromEntries([["AWS_BEARER_TOKEN_BEDROCK", "bedrock-secret"]]))).toEqual(
    {},
  );
  expect(gatewayAuthHeadersOf({})).toEqual({});
});

test("parses safe unique model IDs and groups them deterministically by provider prefix for session MCP guides", () => {
  const ids = parseGatewayModelIds({
    data: [
      { id: "claude-opus-5-5" },
      { id: "claude-fable-5-2" },
      { id: "claude-fable-5-2" },
      { id: "claude-oai--6.2-sol" },
      { id: "claude-antigravity--gem-4-neon" },
      { id: "bad`model\n## Inject" },
      { id: "" },
    ],
  });
  expect(ids).toEqual([
    "claude-opus-5-5",
    "claude-fable-5-2",
    "claude-oai--6.2-sol",
    "claude-antigravity--gem-4-neon",
  ]);
  const note = gatewayModelsNoteOf(ids);
  expect(note).toContain("## Live Gateway Model IDs");
  expect(note).toContain("verbatim as `model`");
  expect(note).toContain("other model families");
  expect(note).toContain("only to inherit");
  expect(note).toContain("- Anthropic / default: `claude-fable-5-2`, `claude-opus-5-5`");
  expect(note).toContain("- `claude-antigravity--`: `claude-antigravity--gem-4-neon`");
  expect(note).toContain("- `claude-oai--`: `claude-oai--6.2-sol`");
  expect(note?.indexOf("claude-antigravity--")).toBeLessThan(note?.indexOf("claude-oai--") ?? -1);
  expect(gatewayModelsNoteForServer("ccd_session", note)).toBe(note);
  expect(gatewayModelsNoteForServer("ccd_session_mgmt", note)).toBe(note);
  expect(gatewayModelsNoteForServer("ccd_turn", note)).toBeUndefined();
  expect(gatewayModelsNoteOf([])).toBeUndefined();
});
