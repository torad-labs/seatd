import { describe, expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { PIPE_CONTROL_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import { connectTo, startRecordingDaemon } from "./_fake-daemon.ts";

function helloWith(capabilities: readonly string[]): JsonValue {
  return {
    ok: true,
    result: { authenticated: true, protocolVersion: 1, capabilities, writeEnc: ["latin1", "base64"] },
  };
}

const CONTROL_HELLO = helloWith(["write-enc", PIPE_CONTROL_CAPABILITY]);

describe("pipeControl setModel client helper", () => {
  test("setModel sends pipeControl setModel and decodes persistedInDesktop", async () => {
    const reply = {
      ok: true,
      result: {
        seat: "eli",
        kind: "setModel",
        model: "claude-antigravity--gem-4-carbon",
        via: "desktop",
        persistedInDesktop: true,
        note: "Switched model",
      },
    };
    const { daemon, seen } = startRecordingDaemon([reply], CONTROL_HELLO);
    const client = await connectTo(daemon);
    try {
      expect(await client.setModel("eli", "claude-antigravity--gem-4-carbon")).toEqual({
        ok: true,
        value: {
          seat: "eli",
          kind: "setModel",
          model: "claude-antigravity--gem-4-carbon",
          via: "desktop",
          isPersistedInDesktop: true,
          note: "Switched model",
        },
      });
      expect(seen).toEqual([
        {
          verb: "pipeControl",
          args: {
            seat: "eli",
            acceptUncertain: true,
            action: { kind: "setModel", model: "claude-antigravity--gem-4-carbon" },
          },
        },
      ]);
    } finally {
      client.close();
      daemon.stop();
    }
  });

  test("refuses locally without sending when daemon lacks pipe-control capability", async () => {
    const { daemon, seen } = startRecordingDaemon([], helloWith(["write-enc"]));
    const client = await connectTo(daemon);
    try {
      const result = await client.setModel("eli", "claude-opus-4-6");
      expect(result).toMatchObject({
        ok: false,
        error: { kind: "refused", reason: expect.stringContaining(PIPE_CONTROL_CAPABILITY) },
      });
      expect(seen).toEqual([]);
    } finally {
      client.close();
      daemon.stop();
    }
  });
});

describe("pipeControl answerQuestion client helper", () => {
  test("answerQuestion sends pipeControl answerQuestion and preserves structured status", async () => {
    const replies = [
      {
        ok: true,
        result: {
          seat: "eli",
          kind: "answerQuestion",
          status: "answered",
          requestId: "req-1",
          toolUseId: "toolu_1",
          behavior: "allow",
        },
      },
      {
        ok: true,
        result: {
          seat: "eli",
          kind: "answerQuestion",
          status: "not-pending",
          reason: "no pending AskUserQuestion on seat",
        },
      },
    ];
    const { daemon, seen } = startRecordingDaemon(replies, CONTROL_HELLO);
    const client = await connectTo(daemon);
    try {
      expect(
        await client.answerQuestion("eli", { toolUseId: "toolu_1", answers: { question: "Yes" } }),
      ).toEqual({
        ok: true,
        value: {
          seat: "eli",
          kind: "answerQuestion",
          status: "answered",
          requestId: "req-1",
          toolUseId: "toolu_1",
          behavior: "allow",
        },
      });
      expect(await client.answerQuestion("eli", { deny: true })).toEqual({
        ok: true,
        value: {
          seat: "eli",
          kind: "answerQuestion",
          status: "not-pending",
          reason: "no pending AskUserQuestion on seat",
        },
      });
      expect(seen).toEqual([
        {
          verb: "pipeControl",
          args: {
            seat: "eli",
            acceptUncertain: true,
            action: { kind: "answerQuestion", toolUseId: "toolu_1", answers: { question: "Yes" } },
          },
        },
        {
          verb: "pipeControl",
          args: { seat: "eli", acceptUncertain: true, action: { kind: "answerQuestion", deny: true } },
        },
      ]);
    } finally {
      client.close();
      daemon.stop();
    }
  });
});
