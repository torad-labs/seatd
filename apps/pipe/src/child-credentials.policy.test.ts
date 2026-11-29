import { expect, test } from "bun:test";
import { stripChildCredentials } from "./child-credentials.policy.ts";

test("child credentials are omitted without changing the translator environment", () => {
  const env = Object.freeze(
    Object.fromEntries([
      ["ANTHROPIC_API_KEY", "synthetic"],
      ["ANTHROPIC_AUTH_TOKEN", "synthetic"],
      ["ANTHROPIC_CUSTOM_HEADERS", "x-api-key: synthetic"],
      ["ANTHROPIC_FOUNDRY_API_KEY", "synthetic"],
      ["CLAUDE_CODE_OAUTH_TOKEN", "synthetic"],
      ["CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "synthetic"],
      ["CLAUDE_CODE_MESSAGING_TOKEN", "synthetic"],
      ["AWS_BEARER_TOKEN_BEDROCK", "synthetic"],
      ["CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CUSTOM_AUTH"],
      ["CUSTOM_AUTH", "synthetic"],
      ["CUSTOM_AUTH_OTHER", "kept"],
      ["PATH", "/bin"],
      ["UNSET", undefined],
    ]),
  );
  expect(Object.entries(stripChildCredentials(env))).toEqual([
    ["CUSTOM_AUTH_OTHER", "kept"],
    ["PATH", "/bin"],
  ]);
  expect(env.CUSTOM_AUTH).toBe("synthetic");
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe("synthetic");
});

test("only named credential keys are omitted without a selector", () => {
  const env = Object.fromEntries([
    ["CUSTOM_AUTH", "kept"],
    ["ANTHROPIC_API_KEY", "synthetic"],
  ]);
  expect(Object.entries(stripChildCredentials(env))).toEqual([["CUSTOM_AUTH", "kept"]]);
});
