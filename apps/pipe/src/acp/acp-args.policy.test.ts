import { describe, expect, test } from "bun:test";
import { ROSTER } from "./_acp-fake-connection.ts";
import {
  claudeProjectFolderOf,
  desktopModelOf,
  highestSemverOf,
  isKeptClaudeModel,
  parseClaudeArgs,
  upstreamModelOf,
} from "./acp-args.policy.ts";

const LONG_REPEAT = 30;
const WRAPPING_REPEAT = 26;
const MAX_SLUG_CHARS = 200;
const HASH_SEPARATOR_END = 201;

describe("parseClaudeArgs", () => {
  test("Desktop's stand-in version takes precedence over the highest installed version without changing launch flags", () => {
    const fallbackVersion = highestSemverOf(["2.1.9", "2.1.335", "2.1.328", "not-a-ver"]);
    expect(fallbackVersion).toBe("2.1.335");
    expect(highestSemverOf(["2.1.335", "2.2.0"])).toBe("2.2.0");
    expect(highestSemverOf(["latest", "invalid"])).toBeUndefined();
    const args = [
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
    ];
    const standIn = "--stands-in-for=/home/user/.config/Claude/claude-code/2.1.330/claude";
    const parsed = parseClaudeArgs([standIn, ...args], { fallbackVersion });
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
    expect(parseClaudeArgs(args, { fallbackVersion })).toEqual({ ...parsed, version: "2.1.335" });
  });
});

describe("model naming", () => {
  test("neutralizes other lab names for Desktop and maps back with tier suffix stripped", () => {
    expect(desktopModelOf("gemini-4-argon")).toBe("claude-antigravity--gem-4-argon");
    expect(upstreamModelOf("claude-antigravity--gem-4-argon[1m]", ROSTER)).toBe("gemini-4-argon");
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

  test("the hash of a long path is a 32-bit one, though its last character takes the sum past that", () => {
    const slug = claudeProjectFolderOf(`/home/u/${"segment-".repeat(WRAPPING_REPEAT)}ewvd42z`);
    expect(slug.slice(HASH_SEPARATOR_END)).toBe("zik0wz");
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
