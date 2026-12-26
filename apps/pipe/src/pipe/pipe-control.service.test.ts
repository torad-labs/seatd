import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { mcpReplyLine, parseSentMcp } from "./_pipe-desktop-call-scene.ts";
import { createPipeControl, type PipeControlRunner } from "./pipe-control.service.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";

const SHORT_TIMEOUT_MS = 40;

test("a bare tag is refused locally; a retry uses the picker id and ignores the previous call's late reply", async () => {
  const { control, interceptor, toDesktop } = desktopScene();
  const bridge = pipeBindings.process.desktop.startSession;
  expect(control.capabilities()).not.toContain("desktop-set-model");
  expect(
    await control.execute({
      id: "ctrl-bare",
      kind: "desktopSetModel",
      hostSession: "local_t",
      model: "[1m]",
    }),
  ).toMatchObject({ ok: false, errorKind: "refused" });
  expect(toDesktop).toEqual([]);

  const target = { kind: "desktopSetModel", hostSession: "local_target", model: "claude-opus-4-6" } as const;
  expect(await control.execute({ ...target, id: "ctrl-to" })).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason: expect.stringContaining("may still switch"),
  });
  const timedOut = parseSentMcp(toDesktop[0] ?? "");
  const pending = control.execute({ ...target, id: "ctrl-1", model: `${target.model}[1m]` });
  const sent = parseSentMcp(toDesktop[1] ?? "");
  expect(
    interceptor.tryTakeAnswer(
      mcpReplyLine(timedOut.requestId, { jsonrpc: "2.0", id: "x", result: { content: [] } }),
    ),
  ).toBe(true);
  expect(sent.subtype).toBe("mcp_message");
  expect(sent.serverName).toBe("ccd_session_mgmt");
  expect(sent.toolName).toBe("set_session_model");
  expect(sent.toolArgs).toEqual({
    ...bridge.wireObject([["session_id", "local_target"]]),
    model: "claude-opus-4-6",
  });

  expect(
    interceptor.tryTakeAnswer(
      mcpReplyLine(sent.requestId, {
        jsonrpc: "2.0",
        id: "seatd-set-model-test",
        result: { content: [{ type: "text", text: "Model updated for local_target" }] },
      }),
    ),
  ).toBe(true);
  expect(await pending).toEqual({
    id: "ctrl-1",
    ok: true,
    via: "desktop",
    note: "Model updated for local_target",
  });
  interceptor.stop();
});

function desktopScene(): {
  readonly control: PipeControlRunner;
  readonly interceptor: DesktopCalls;
  readonly toDesktop: string[];
} {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  let nextId = 0;
  const interceptor = createDesktopCalls({
    writeToDesktop: (line: string): number => toDesktop.push(line),
    uuid: (): string => {
      nextId += 1;
      return `u-${nextId}`;
    },
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: interceptor.forward,
    },
    desktopTimeoutMs: SHORT_TIMEOUT_MS,
    uuid: (): string => "test",
  });
  return { control, interceptor, toDesktop };
}
test("only an explicit rejection at the envelope, RPC or tool layer makes a failed switch certain", async () => {
  const { control, interceptor, toDesktop } = desktopScene();
  const rpc = { jsonrpc: "2.0", id: "seatd-set-model-test" };
  const incomplete =
    "Desktop returned an unmatched or incomplete model reply; the switch may still take effect";
  const badModel = 'Unknown model "bad-model"';
  for (const [id, hostSession, model, reply, errorKind, reason] of [
    [
      "tool",
      "local_target",
      "bad-model",
      { ...rpc, result: { isError: true, content: [{ type: "text", text: badModel }] } },
      "refused",
      badModel,
    ],
    [
      "rpc",
      "local_target",
      "claude-opus-4-6",
      { ...rpc, error: { code: -32_602, message: "No such session" } },
      "refused",
      "No such session",
    ],
    ["envelope", "self", "opus", undefined, "refused", "User declined"],
    [
      "wrong id",
      "self",
      "opus",
      { id: "wrong", result: { content: [{ type: "text", text: "Success elsewhere" }] } },
      "uncertain",
      incomplete,
    ],
    ["empty", "self", "opus", { id: rpc.id, result: {} }, "uncertain", incomplete],
  ] as const) {
    const pending = control.execute({ id, kind: "desktopSetModel", hostSession, model });
    const sent = parseSentMcp(toDesktop.at(-1) ?? "");
    expect(sent.toolArgs, id).toEqual({
      ...pipeBindings.process.desktop.startSession.wireObject([["session_id", hostSession]]),
      model,
    });
    let answer: string;
    if (reply === undefined) {
      const response = Object.fromEntries([
        ["request_id", sent.requestId],
        ["subtype", "error"],
        ["error", "User declined"],
      ]);
      answer = JSON.stringify({ type: "control_response", response });
    } else {
      answer = mcpReplyLine(sent.requestId, reply);
    }
    expect(interceptor.tryTakeAnswer(answer), id).toBe(true);
    expect(await pending, id).toEqual({ id, ok: false, reason, errorKind });
  }
  interceptor.stop();
});

test("an unanswered Desktop switch says what the launcher holds it for; an effort it does not hold says nothing of it", async () => {
  const bridge = pipeBindings.process.desktop.startSession;
  const control = createPipeControl({
    desktopMcp: { bridge, forwardMcp: () => Promise.resolve(undefined) },
    heldChange: () => "the session first waits for what its program still runs to end: bun run dev",
  });
  const target = { id: "ctrl", hostSession: "self" } as const;
  expect(await control.execute({ ...target, kind: "desktopSetModel", model: "opus" })).toMatchObject({
    errorKind: "uncertain",
    reason: expect.stringContaining("still runs to end: bun run dev; the switch may still take effect"),
  });
  expect(await control.execute({ ...target, kind: "desktopSetEffort", effort: "high" })).toMatchObject({
    errorKind: "uncertain",
    reason: expect.not.stringContaining("bun run dev"),
  });
});
