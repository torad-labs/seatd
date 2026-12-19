import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { until } from "./_pipe-scene.ts";
import { createPipeControl, type PipeControlRunner } from "./pipe-control.service.ts";
import type { DesktopRecord } from "./pipe-desktop.port.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";
import { createRelay } from "./pipe-relay.service.ts";
import type { Relay } from "./pipe-relay.types.ts";

const WAIT_TIMEOUT_MS = 100;
const FIRST_LINE_HALF_MS: number = Math.floor(WAIT_TIMEOUT_MS / 2);
const ELAPSED_BEFORE_FIRST_LINE_MS = 30;
const REMAINING_AFTER_FIRST_LINE_MS: number = WAIT_TIMEOUT_MS - ELAPSED_BEFORE_FIRST_LINE_MS;
const FIRST_LINE_PART_A = '{"type":"control_request","request_id":"init",';
const FIRST_LINE_PART_B = '"request":{}}\n';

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
  readonly seenTimeouts?: number[] | undefined;
  readonly forceTimeoutReply?: boolean | undefined;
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
      ) => {
        if (callOptions?.timeoutMs !== undefined) {
          options.seenTimeouts?.push(callOptions.timeoutMs);
        }
        if (options.forceTimeoutReply === true) {
          return Promise.resolve(undefined);
        }
        return interceptor.forward(serverName, message, callOptions);
      },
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

function createInterceptedRelay(written: Uint8Array[]): {
  readonly relay: Relay;
  bindInterceptor(interceptor: DesktopCalls): void;
} {
  const sceneHolder: { interceptor?: DesktopCalls } = {};
  const relay = createRelay(
    {
      write: (bytes: Uint8Array): void => {
        written.push(bytes);
      },
      end: (): void => undefined,
    },
    {
      controlPrefixes: ['{"type":"control_response"'],
      onControlLine: (line: string) => {
        if (sceneHolder.interceptor?.tryTakeAnswer(line) === true) {
          return "consume";
        }
        return "pass";
      },
    },
  );
  return {
    relay,
    bindInterceptor: (interceptor: DesktopCalls): void => {
      sceneHolder.interceptor = interceptor;
    },
  };
}

test("desktopSetModel waits across a split first line and receives Desktop's answer through the relay", async () => {
  const written: Uint8Array[] = [];
  const { relay, bindInterceptor } = createInterceptedRelay(written);
  const partOneRead = Promise.withResolvers<void>();
  const allowPartTwo = Promise.withResolvers<void>();
  const allowReply = Promise.withResolvers<string>();
  const closeInput = Promise.withResolvers<void>();
  const scene = sceneWith({ relay });
  bindInterceptor(scene.interceptor);
  const pending = scene.control.execute({
    id: "ctrl-early",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "claude-opus-5-5",
  });
  const pumping = relay.pump(
    (async function* input(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode(FIRST_LINE_PART_A);
      partOneRead.resolve();
      await allowPartTwo.promise;
      yield new TextEncoder().encode(FIRST_LINE_PART_B);
      yield new TextEncoder().encode(`${await allowReply.promise}\n`);
      await closeInput.promise;
    })(),
  );
  await partOneRead.promise;
  await Promise.resolve();
  expect(scene.toDesktop).toHaveLength(0);
  expect(relay.hasFirstLine()).toBe(false);

  allowPartTwo.resolve();
  await until(() => scene.toDesktop.length === 1, "set_session_model sent after complete first line");
  const writtenText = written.map((chunk) => new TextDecoder().decode(chunk)).join("");
  expect(writtenText).toBe(`${FIRST_LINE_PART_A}${FIRST_LINE_PART_B}`);
  expect(relay.hasFirstLine()).toBe(true);

  const rpcId = requestIdOf(scene.toDesktop[0] ?? "");
  allowReply.resolve(
    mcpReplyLine(rpcId, {
      jsonrpc: "2.0",
      id: "seatd-set-model-test",
      result: { content: [{ type: "text", text: "ok" }] },
    }),
  );
  expect(await pending).toEqual({ id: "ctrl-early", ok: true, via: "desktop", note: "ok" });
  closeInput.resolve();
  await pumping;
  scene.interceptor.stop();
});

test("desktopSetModel reports transport without calling Desktop when input closes before the first line", async () => {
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
  expect(await pending).toMatchObject({ ok: false, errorKind: "transport" });
  expect(scene.toDesktop).toHaveLength(0);
  scene.interceptor.stop();
});

test("desktopSetModel reserves half the budget for Desktop and reports remainingMs on answer timeout", async () => {
  const timer = manualPipeTimer();
  const seenTimeouts: number[] = [];
  const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
  const scene = sceneWith({
    relay,
    desktopTimeoutMs: WAIT_TIMEOUT_MS,
    timer,
    seenTimeouts,
    forceTimeoutReply: true,
  });
  const pending = scene.control.execute({
    id: "ctrl-budget",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "claude-opus-5-5",
  });
  timer.advance(ELAPSED_BEFORE_FIRST_LINE_MS);
  const pumping = relay.pump(
    (async function* input(): AsyncGenerator<Uint8Array> {
      await Promise.resolve();
      yield new TextEncoder().encode(`${FIRST_LINE_PART_A}${FIRST_LINE_PART_B}`);
    })(),
  );
  const outcome = await pending;
  await pumping;
  expect(seenTimeouts).toEqual([REMAINING_AFTER_FIRST_LINE_MS]);
  expect(outcome).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason:
      `Desktop did not answer ccd_session_mgmt.set_session_model within ${REMAINING_AFTER_FIRST_LINE_MS} ms; ` +
      "it may still switch the model",
  });
  scene.interceptor.stop();
});

test("desktopSetModel reports transport at half-budget timeout and aborted waiters settle immediately", async () => {
  const timer = manualPipeTimer();
  const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
  const controller = new AbortController();
  const directWait = relay.waitForFirstLine({ signal: controller.signal });
  controller.abort();
  expect(await directWait).toBe(false);

  const scene = sceneWith({ relay, desktopTimeoutMs: WAIT_TIMEOUT_MS, timer });
  const pending = scene.control.execute({
    id: "ctrl-timeout",
    kind: "desktopSetModel",
    hostSession: "self",
    model: "claude-opus-5-5",
  });
  timer.advance(FIRST_LINE_HALF_MS);
  expect(await pending).toMatchObject({
    ok: false,
    errorKind: "transport",
    reason: `Desktop did not send its first line within ${FIRST_LINE_HALF_MS} ms; the model was not switched`,
  });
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
