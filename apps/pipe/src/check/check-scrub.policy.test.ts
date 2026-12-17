import { expect, test } from "bun:test";
import { scrubbedLine, scrubbedText } from "./check-scrub.policy.ts";

/*
 * A check's records never hold a credential, live or dead. This protects that a `session/new` carrying an MCP
 * server's bearer, headers and environment is kept without any of them, that a credential in plain text or a URL's
 * query is scrubbed too, and that what the questions read (the prompt, the session's folder, token counts) is kept.
 */

/** A value no record may keep, built so no source file holds one. */
const CREDENTIAL = ["check", "test", "credential", "7f3a"].join("-");
const SCRUBBED = "[scrubbed]";

function sessionNewLine(): string {
  const headers = [
    { name: "Authorization", value: `Bearer ${CREDENTIAL}` },
    { name: "X-Api-Key", value: CREDENTIAL },
    { name: "Accept", value: "application/json" },
  ];
  const env = [
    { name: "GITHUB_TOKEN", value: CREDENTIAL },
    { name: "LANG", value: "C" },
  ];
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "session/new",
    params: {
      cwd: "/tmp/check/work",
      mcpServers: [
        { type: "http", name: "seatd", url: `http://127.0.0.1:1/mcp?token=${CREDENTIAL}`, headers },
        { name: "tools", command: "tools-server", args: ["--stdio"], env },
      ],
      token: CREDENTIAL,
      auth: { accessToken: CREDENTIAL, apiKey: CREDENTIAL },
    },
  });
}

test("a session/new carrying a bearer, headers, environment and a token field is kept without any of them", () => {
  const kept = scrubbedLine(sessionNewLine());

  expect(kept).not.toContain(CREDENTIAL);
  expect(JSON.parse(kept)).toMatchObject({
    method: "session/new",
    params: {
      cwd: "/tmp/check/work",
      mcpServers: [
        {
          name: "seatd",
          url: `http://127.0.0.1:1/mcp?token=${SCRUBBED}`,
          headers: [
            { name: "Authorization", value: "[scrubbed]" },
            { name: "X-Api-Key", value: "[scrubbed]" },
            { name: "Accept", value: "application/json" },
          ],
        },
        {
          env: [
            { name: "GITHUB_TOKEN", value: "[scrubbed]" },
            { name: "LANG", value: "C" },
          ],
        },
      ],
      token: "[scrubbed]",
      auth: { accessToken: "[scrubbed]", apiKey: "[scrubbed]" },
    },
  });
});

test("a credential in plain text is scrubbed, and the words around it are kept", () => {
  expect(scrubbedText(`agent: Authorization: Bearer ${CREDENTIAL} refused`)).toBe(
    "agent: Authorization: Bearer [scrubbed] refused",
  );
  expect(scrubbedLine(`GET /mcp?session=1&access_token=${CREDENTIAL}#top`)).toBe(
    `GET /mcp?session=1&access_token=${SCRUBBED}#top`,
  );
});

test("what the questions read is kept: the prompt, the reply, and token counts", () => {
  const prompt = JSON.stringify({
    method: "session/prompt",
    params: { prompt: [{ type: "text", text: "Seatd check sc-1. Reply with the single word DONE." }] },
  });
  const usage = JSON.stringify({ type: "result", usage: { inputTokens: 1200, outputTokens: 40 } });

  expect(scrubbedLine(prompt)).toBe(prompt);
  expect(scrubbedLine(usage)).toBe(usage);
});
