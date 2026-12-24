import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import { mcpReplyLine, parseSentMcp } from "./_pipe-desktop-call-scene.ts";
import { until } from "./_pipe-scene.ts";
import { createPipeControl, type PipeControlRunner } from "./pipe-control.service.ts";
import { createDesktopCalls, type DesktopCalls } from "./pipe-desktop-calls.service.ts";
import { createRelay } from "./pipe-relay.service.ts";
import type { Relay } from "./pipe-relay.types.ts";

const WAIT_TIMEOUT_MS = 100;
const FIRST_LINE_HALF_MS: number = Math.floor(WAIT_TIMEOUT_MS / 2);
const ELAPSED_BEFORE_FIRST_LINE_MS = 30;
const REMAINING_AFTER_FIRST_LINE_MS: number = WAIT_TIMEOUT_MS - ELAPSED_BEFORE_FIRST_LINE_MS;
const FIRST_LINE_PART_A = '{"type":"control_request","request_id":"init",';
const FIRST_LINE_PART_B = '"request":{}}\n';

function sceneWith(options: {
  readonly relay?: Relay | undefined;
  readonly desktopTimeoutMs?: number | undefined;
  readonly timer?: ReturnType<typeof manualPipeTimer> | undefined;
}): {
  readonly control: PipeControlRunner;
  readonly interceptor: DesktopCalls;
  readonly toDesktop: string[];
  readonly errors: string[];
} {
  const bridge = pipeBindings.process.desktop.startSession;
  const toDesktop: string[] = [];
  const errors: string[] = [];
  const interceptor = createDesktopCalls({
    onError: (message: string): number => errors.push(message),
    writeToDesktop: (line: string): number => toDesktop.push(line),
    uuid: (): string => "u-first-line",
  });
  const control = createPipeControl({
    desktopMcp: {
      bridge,
      forwardMcp: interceptor.forward,
    },
    uuid: (): string => "test",
    ...(options.relay !== undefined && { relay: options.relay }),
    ...(options.desktopTimeoutMs !== undefined && { desktopTimeoutMs: options.desktopTimeoutMs }),
    ...(options.timer !== undefined && { timer: options.timer }),
  });
  return { control, interceptor, toDesktop, errors };
}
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
  expect(scene.control.capabilities()).toContain("desktop-set-model");
  expect(scene.control.capabilities()).not.toContain("pipe-set-model");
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

  const { requestId: rpcId } = parseSentMcp(scene.toDesktop[0] ?? "");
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

test("desktopSetModel reserves half the budget for Desktop and reports remainingMs on answer timeout", async () => {
  const timer = manualPipeTimer();
  const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
  const scene = sceneWith({
    relay,
    desktopTimeoutMs: WAIT_TIMEOUT_MS,
    timer,
  });
  // The budget counts from the command, not from when the clock started.
  timer.advance(WAIT_TIMEOUT_MS);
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
  expect(scene.errors).toEqual([
    `seatd-pipe: Desktop did not answer call seatd-pipe-model-u-first-line within ${REMAINING_AFTER_FIRST_LINE_MS}ms`,
  ]);
  expect(outcome).toMatchObject({
    ok: false,
    errorKind: "uncertain",
    reason:
      `Desktop did not answer ccd_session_mgmt.set_session_model within ${REMAINING_AFTER_FIRST_LINE_MS} ms; ` +
      "it may still switch the model",
  });
  scene.interceptor.stop();
});

test("abort, timeout, stop and EOF release only their first-line waiters without sending model calls", async () => {
  const timer = manualPipeTimer();
  const relay = createRelay({ write: (): void => undefined, end: (): void => undefined });
  const scene = sceneWith({ relay, desktopTimeoutMs: WAIT_TIMEOUT_MS, timer });
  const command = { kind: "desktopSetModel", hostSession: "self", model: "claude-opus-5-5" } as const;
  const controller = new AbortController();
  const directWait = relay.waitForFirstLine({ signal: controller.signal });
  const pending = scene.control.execute({ ...command, id: "ctrl-timeout" });
  controller.abort();
  expect(await directWait).toBe(false);
  timer.advance(FIRST_LINE_HALF_MS - 1);
  expect(timer.pending()).toBe(1);
  timer.advance(1);
  expect(await pending).toEqual({
    id: "ctrl-timeout",
    ok: false,
    errorKind: "transport",
    reason: `Desktop did not send its first line within ${FIRST_LINE_HALF_MS} ms; the model was not switched`,
  });
  const stopped = scene.control.execute({ ...command, id: "ctrl-stop" });
  const peer = sceneWith({ relay, desktopTimeoutMs: WAIT_TIMEOUT_MS, timer });
  const closed = peer.control.execute({ ...command, id: "ctrl-eof" });
  scene.control.stop();
  expect(await stopped).toEqual({
    id: "ctrl-stop",
    ok: false,
    errorKind: "transport",
    reason: "Desktop MCP channel is unavailable",
  });
  expect(timer.pending()).toBe(1);
  await relay.pump(
    (async function* empty(): AsyncGenerator<Uint8Array> {
      await Promise.resolve();
      yield new Uint8Array(0);
    })(),
  );
  expect(await closed).toEqual({
    id: "ctrl-eof",
    ok: false,
    errorKind: "transport",
    reason: "Desktop closed input before sending its first line; the model was not switched",
  });
  expect(timer.pending()).toBe(0);
  expect([...scene.toDesktop, ...peer.toDesktop]).toEqual([]);
  scene.interceptor.stop();
  peer.interceptor.stop();
});
