import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { until } from "./_pipe-scene.ts";
import { createPipeControl, type PipeControlRunner } from "./pipe-control.service.ts";
import type { DesktopRecord } from "./pipe-desktop.port.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";
import { createRelay, type Relay } from "./pipe-relay.service.ts";

const WAIT_TIMEOUT_MS = 100;
const FIRST_LINE = '{"type":"control_request","request_id":"init","request":{}}\n';

function mcpReplyLine(requestId: string, mcpResponse: DesktopRecord): string {
  const bridge = pipeBindings.process.desktop.startSession;
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      ...bridge.wireObject([["request_id", requestId]]),
      response: bridge.wireObject([["mcp_response", mcpResponse]]),
    },
  });
}

function requestIdOf(raw: string): string {
  const bridge = pipeBindings.process.desktop.startSession;
  const parsed: unknown = JSON.parse(raw);
  if (!bridge.isJsonRecord(parsed)) {
    throw new Error("expected JSON record");
  }
  return bridge.stringField(parsed, "request_id") ?? "";
}

function sceneWith(options: {
  readonly relay?: Relay | undefined;
  readonly desktopTimeoutMs?: number | undefined;
  readonly timer?: ReturnType<typeof manualPipeTimer> | undefined;
}): {
  readonly control: PipeControlRunner;
  readonly interceptor: DesktopCalls;
  readonly toDesktop: string[];
} {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  const interceptor = createDesktopCalls({
    writeToDesktop: (line: string): number => toDesktop.push(line),
    uuid: (): string => "u-first-line",
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: (
        serverName: string,
        message: DesktopRecord,
        callOptions?: { readonly timeoutMs?: number },
      ) => interceptor.forward(serverName, message, callOptions),
    },
    uuid: (): string => "test",
    ...(options.relay !== undefined && { relay: options.relay }),
    ...(options.desktopTimeoutMs !== undefined && { desktopTimeoutMs: options.desktopTimeoutMs }),
    ...(options.timer !== undefined && { timer: options.timer }),
  });
  return { control, interceptor, toDesktop };
}

test("capabilities omit desktop-set-model when no relay is attached", () => {
  const scene = sceneWith({});
  expect(scene.control.capabilities()).not.toContain("desktop-set-model");
  scene.interceptor.stop();
});

test("desktopSetModel before Desktop's first line waits for it before sending to Desktop", async () => {
  const written: Uint8Array[] = [];
  const relay = createRelay({
    write: (bytes: Uint8Array): void => {
      written.push(bytes);
    },
    end: (): void => undefined,
  });
  const scene = sceneWith({ relay });
  const pending = scene.control.execute({
    id: "ctrl-early",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "claude-opus-5-5",
  });
  await Promise.resolve();
  expect(scene.toDesktop).toHaveLength(0);
  expect(written).toHaveLength(0);

  const caller = Promise.withResolvers<void>();
  const pumping = relay.pump(
    (async function* input(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode(FIRST_LINE);
      await caller.promise;
    })(),
  );
  await until(() => scene.toDesktop.length === 1, "set_session_model sent after Desktop's first line");
  expect(written).toHaveLength(1);
  expect(relay.hasFirstLine()).toBe(true);

  const rpcId = requestIdOf(scene.toDesktop[0] ?? "");
  scene.interceptor.tryTakeAnswer(
    mcpReplyLine(rpcId, {
      jsonrpc: "2.0",
      id: "seatd-set-model-test",
      result: { content: [{ type: "text", text: "ok" }] },
    }),
  );
  expect(await pending).toEqual({ id: "ctrl-early", ok: true, via: "desktop", note: "ok" });
  caller.resolve();
  await pumping;
  scene.interceptor.stop();
});

test("desktopSetModel refuses without calling Desktop when input closes before the first line", async () => {
  const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
  const scene = sceneWith({ relay });
  const pending = scene.control.execute({
    id: "ctrl-eof",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "claude-opus-5-5",
  });
  await relay.pump(
    (async function* empty(): AsyncGenerator<Uint8Array> {
      await Promise.resolve();
      yield new Uint8Array(0);
    })(),
  );
  expect(await pending).toMatchObject({ ok: false, errorKind: "refused" });
  expect(scene.toDesktop).toHaveLength(0);
  scene.interceptor.stop();
});

test("desktopSetModel refuses without calling Desktop when the first line times out", async () => {
  const timer = manualPipeTimer();
  const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
  const scene = sceneWith({ relay, desktopTimeoutMs: WAIT_TIMEOUT_MS, timer });
  const pending = scene.control.execute({
    id: "ctrl-timeout",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "claude-opus-5-5",
  });
  timer.advance(WAIT_TIMEOUT_MS);
  expect(await pending).toMatchObject({ ok: false, errorKind: "refused" });
  expect(scene.toDesktop).toHaveLength(0);
  relay.stop();
  scene.interceptor.stop();
});

test("desktopSetModel exits cleanly as transport when stopped while waiting for the first line", async () => {
  const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
  const scene = sceneWith({ relay });
  const pending = scene.control.execute({
    id: "ctrl-stop",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "claude-opus-5-5",
  });
  scene.control.stop();
  expect(await pending).toMatchObject({ ok: false, errorKind: "transport" });
  expect(scene.toDesktop).toHaveLength(0);
  relay.stop();
  scene.interceptor.stop();
});
