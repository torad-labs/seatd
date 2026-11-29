import { describe, expect, test } from "bun:test";
import {
  adapterFor,
  assistantLine,
  codexAssistantLine,
  codexRolloutPath,
  codexSessionMeta,
  codexUserLine,
  locatedPath,
  userLine,
  withHome,
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";

describe("transcript adapter reading the newest reply of a claude seat", () => {
  test("readLatestAssistantText returns newest assistant text for claude", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-assist";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [
        assistantLine("first answer"),
        userLine("question"),
        assistantLine("second answer"),
        assistantLine("latest answer"),
      ]);
      expect(adapter.readLatestAssistantText(path)).toBe("latest answer");
    });
  });

  test("readLatestAssistantText skips assistant turns containing tool_use", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-tool";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      const toolTurn = {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "tool answer" },
            { type: "tool_use", id: "toolu_1", name: "read", input: {} },
          ],
        },
      };
      writeTranscript(path, [assistantLine("good answer"), toolTurn, userLine("next")]);
      // Latest assistant after tool turn should be the good one, since tool turn is dropped
      expect(adapter.readLatestAssistantText(path)).toBe("good answer");
    });
  });
});

describe("transcript adapter reading the newest reply in other shapes", () => {
  test("readLatestAssistantText works for codex payload shapes", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/code";
      const sessionId = "019a0000-0000-7000-8000-000000000006";
      const rollout = codexRolloutPath(homeDir, { day: "2026/10/16", sessionId });
      writeTranscript(rollout, [
        codexSessionMeta({ cwd: workDir }),
        codexUserLine("hello codex"),
        codexAssistantLine("codex answer one"),
        codexAssistantLine("codex answer two"),
      ]);
      const adapter = adapterFor(homeDir, () => ({
        provider: "codex",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      expect(path).toBe(rollout);
      expect(adapter.readLatestAssistantText(path)).toBe("codex answer two");
    });
  });

  test("readLatestAssistantText returns undefined when only user turns or empty", () => {
    withHome((homeDir) => {
      const workDir = "/home/m/x";
      const sessionId = "sess-no-assist";
      const adapter = adapterFor(homeDir, () => ({
        provider: "claude",
        workDir,
        harnessSessionId: sessionId,
      }));
      const path = locatedPath(adapter, "builder-a");
      writeTranscript(path, [userLine("only user")]);
      expect(adapter.readLatestAssistantText(path)).toBeUndefined();
      writeTranscript(path, []);
      expect(adapter.readLatestAssistantText(path)).toBeUndefined();
    });
  });
});
