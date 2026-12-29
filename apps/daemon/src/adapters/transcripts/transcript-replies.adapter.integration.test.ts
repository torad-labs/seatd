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
  writeTranscript,
} from "./_transcript-adapter-fixtures.ts";
import { withHome } from "./_transcript-locator-fixtures.ts";

describe("transcript adapter reading the newest reply of a claude seat", () => {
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
      writeTranscript(path, []);
      expect(adapter.readLatestAssistantText(path)).toBeUndefined();
      writeTranscript(path, [userLine("only user")]);
      expect(adapter.readLatestAssistantText(path)).toBeUndefined();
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
      writeTranscript(path, [
        userLine("only user"),
        assistantLine("old"),
        assistantLine("good answer"),
        toolTurn,
        userLine("next"),
      ]);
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
});
