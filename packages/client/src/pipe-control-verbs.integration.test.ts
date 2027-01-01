import { describe, expect, test } from "bun:test";
import {
  PIPE_CONTROL_CAPABILITY,
  PIPE_CONTROL_PERMISSION_CAPABILITY,
} from "@seatd/protocol/verb-pipe-control";
import { connectTo, helloWith, startRecordingDaemon } from "./_fake-daemon.ts";

const CONTROL_HELLO = helloWith("write-enc", PIPE_CONTROL_CAPABILITY);

describe("pipeControl setModel client helper", () => {
  test("setModel sends pipeControl setModel and decodes persistedInDesktop", async () => {
    const reply = {
      ok: true,
      result: {
        seat: "lab",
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
      expect(await client.setModel("lab", "claude-antigravity--gem-4-carbon")).toEqual({
        ok: true,
        value: {
          seat: "lab",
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
            seat: "lab",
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
    const { daemon, seen } = startRecordingDaemon([], helloWith("write-enc"));
    const client = await connectTo(daemon);
    try {
      const result = await client.setModel("lab", "claude-opus-4-6");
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
          seat: "lab",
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
          seat: "lab",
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
        await client.answerQuestion("lab", { toolUseId: "toolu_1", answers: { question: "Yes" } }),
      ).toEqual({
        ok: true,
        value: {
          seat: "lab",
          kind: "answerQuestion",
          status: "answered",
          requestId: "req-1",
          toolUseId: "toolu_1",
          behavior: "allow",
        },
      });
      expect(await client.answerQuestion("lab", { deny: true })).toEqual({
        ok: true,
        value: {
          seat: "lab",
          kind: "answerQuestion",
          status: "not-pending",
          reason: "no pending AskUserQuestion on seat",
        },
      });
      expect(seen).toEqual([
        {
          verb: "pipeControl",
          args: {
            seat: "lab",
            acceptUncertain: true,
            action: { kind: "answerQuestion", toolUseId: "toolu_1", answers: { question: "Yes" } },
          },
        },
        {
          verb: "pipeControl",
          args: { seat: "lab", acceptUncertain: true, action: { kind: "answerQuestion", deny: true } },
        },
      ]);
    } finally {
      client.close();
      daemon.stop();
    }
  });
});

describe("pipeControl answerPermission client helper", () => {
  const request = {
    requestId: "req-1",
    toolUseId: "toolu_1",
    fingerprint: "9f2c",
    decision: "allow",
  } as const;

  test("answerPermission sends the request's three names and its decision, and reads the receipt", async () => {
    const answered = { seat: "lab", kind: "answerPermission", status: "answered", behavior: "allow" };
    const receipt = { ...answered, requestId: "req-1", toolUseId: "toolu_1" };
    const hello = helloWith("write-enc", PIPE_CONTROL_CAPABILITY, PIPE_CONTROL_PERMISSION_CAPABILITY);
    const { daemon, seen } = startRecordingDaemon([{ ok: true, result: receipt }], hello);
    const client = await connectTo(daemon);
    try {
      expect<unknown>(await client.answerPermission("lab", request)).toEqual({ ok: true, value: receipt });
      expect(seen).toEqual([
        {
          verb: "pipeControl",
          args: { seat: "lab", acceptUncertain: true, action: { kind: "answerPermission", ...request } },
        },
      ]);
    } finally {
      client.close();
      daemon.stop();
    }
  });

  test("a daemon that takes questions only is sent nothing, and is named as lacking the answer", async () => {
    const { daemon, seen } = startRecordingDaemon([], CONTROL_HELLO);
    const client = await connectTo(daemon);
    try {
      expect(await client.answerPermission("lab", request)).toMatchObject({
        ok: false,
        error: { kind: "refused", reason: expect.stringContaining(PIPE_CONTROL_PERMISSION_CAPABILITY) },
      });
      expect(seen).toEqual([]);
    } finally {
      client.close();
      daemon.stop();
    }
  });
});
