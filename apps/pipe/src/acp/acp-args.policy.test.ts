import { describe, expect, test } from "bun:test";
import {
  claudeProjectFolderOf,
  desktopModelOf,
  highestSemverOf,
  isKeptClaudeModel,
  parseClaudeArgs,
  rosterOfSession,
  upstreamModelOf,
} from "./acp-args.policy.ts";

const LONG_REPEAT = 30;
const MAX_SLUG_CHARS = 200;
const HASH_SEPARATOR_END = 201;

describe("parseClaudeArgs", () => {
  test("extracts Desktop's launch flags, add-dirs, and stand-in version", () => {
    const parsed = parseClaudeArgs([
      "--stands-in-for=/home/user/.config/Claude/claude-code/2.1.330/claude",
      "--output-format",
      "stream-json",
      "--model=claude-antigravity--gem-4-argon[1m]",
      "--resume",
      "sess-123",
      "--permission-mode",
      "bypassPermissions",
      "--effort=high",
      "--add-dir",
      "/tmp/a",
      "/tmp/b",
      "--verbose",
    ]);
    expect(parsed).toEqual({
      model: "claude-antigravity--gem-4-argon[1m]",
      resume: "sess-123",
      sessionId: undefined,
      permissionMode: "bypassPermissions",
      effort: "high",
      addDirs: ["/tmp/a", "/tmp/b"],
      version: "2.1.330",
      mcpConfigs: [],
    });
  });

  test("prefers stand-in semver, then fallbackVersion, and picks highest semver numerically", () => {
    expect(highestSemverOf(["2.1.9", "2.1.330", "2.1.328", "not-a-ver", "2.2.0"])).toBe("2.2.0");
    expect(highestSemverOf(["latest", "invalid"])).toBeUndefined();
    expect(
      parseClaudeArgs(["--model=claude-antigravity--gem-4-neon"], { fallbackVersion: "2.1.335" }).version,
    ).toBe("2.1.335");
    expect(
      parseClaudeArgs(["--stands-in-for=/opt/claude-code/2.1.330/claude"], { fallbackVersion: "2.1.335" })
        .version,
    ).toBe("2.1.330");
  });
});

describe("model naming and roster parsing", () => {
  test("neutralizes other lab names for Desktop and maps back with tier suffix stripped", () => {
    const roster = rosterOfSession({
      configOptions: [
        {
          id: "model",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-4-argon", name: "Gemini 4 Argon" },
            { value: "claude-sonnet-4-6", name: "Claude Sonnet" },
          ],
        },
        {
          id: "thought_level",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-low" },
          { modelId: "gemini-4-neon-medium" },
          { modelId: "gemini-4-argon-high" },
        ],
      },
    });
    expect(isKeptClaudeModel("claude-sonnet-4-6")).toBe(true);
    expect(isKeptClaudeModel("gemini-4-neon")).toBe(false);
    expect(roster.models).toEqual([
      { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium"], defaultEffort: "medium" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon", efforts: ["high"], defaultEffort: undefined },
    ]);
    expect(desktopModelOf("gemini-4-argon")).toBe("claude-antigravity--gem-4-argon");
    expect(upstreamModelOf("claude-antigravity--gem-4-argon[1m]", roster)).toBe("gemini-4-argon");
  });
});

describe("claudeProjectFolderOf", () => {
  test("slugs normal paths and hashes paths longer than 200 characters", () => {
    expect(claudeProjectFolderOf("/home/user/Documents/dev/projects/demo/seatd")).toBe(
      "-home-user-Documents-dev-projects-demo-seatd",
    );
    const longPath = `/${"segment-".repeat(LONG_REPEAT)}end`;
    const slug = claudeProjectFolderOf(longPath);
    expect(slug.startsWith("-segment-")).toBe(true);
    expect(slug.length).toBeGreaterThan(MAX_SLUG_CHARS);
    expect(slug.slice(MAX_SLUG_CHARS, HASH_SEPARATOR_END)).toBe("-");
  });
});

describe("isKeptClaudeModel", () => {
  test("a model Desktop keeps is one that names Claude's family, and a name that names no family is the agent's own", () => {
    for (const kept of ["claude-sonnet-4-6", "sonnet", "Opus-4.5", "haiku-4", "fable", "mythos-2"]) {
      expect(isKeptClaudeModel(kept)).toBe(true);
    }
    for (const own of ["neon-4", "argon-high", "gemini-opus-clone"]) {
      expect(isKeptClaudeModel(own)).toBe(false);
    }
  });
});
