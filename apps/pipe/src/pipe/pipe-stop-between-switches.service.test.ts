import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { CONTROL_PREFIXES, isInitializeControlLine } from "./pipe-model-switch.policy.ts";
import {
  behindSwap,
  finishSwapWait,
  stopHeldMessages,
  type WaitState,
} from "./pipe-model-switch-wait.service.ts";
import { createOpenTurnWatch, type OpenTurnWatch, USER_LINE_PREFIX } from "./pipe-open-turn.service.ts";
import { type ControlDecision, createRelay, type RelaySink } from "./pipe-relay.service.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

/* A Stop between two queued model switches (#173) still stops the message released from the first wait. */

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const INITIALIZE = '{"type":"initialize","request_id":"init"}';
const SET_GEMINI =
  '{"type":"control_request","request_id":"sw-1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const SET_FABLE =
  '{"type":"control_request","request_id":"sw-2","request":{"subtype":"set_model","model":"claude-fable-5-2"}}';
const NEXT =
  '{"type":"user","uuid":"next-1","session_id":"s-1","parent_tool_use_id":null,"message":{"role":"user","content":"Then this."}}';
const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';
const STOPPED = '"stop_reason":"cancelled"';
const RELEASE = '{"type":"control_request","request_id":"rel-1","request":{"subtype":"release_switch"}}';
const HOLD_NEXT = '{"type":"control_request","request_id":"hold-next","request":{"subtype":"hold_next"}}';

interface SceneHooks {
  onRelease?(): void;
  onHoldNext?(): void;
}

interface Scene {
  readonly state: WaitState;
  readonly openTurn: OpenTurnWatch;
  readonly written: string[];
  readonly emitted: string[];
  readonly relay: ReturnType<typeof createRelay>;
  finishFirstSwitch(): void;
  startSecondSwitch(): void;
  waitFor(key: string): Promise<void>;
}

function decideControlFor(
  state: WaitState,
  flags: { isFirstFinished: boolean; isSecondStarted: boolean },
  actions: SceneHooks & { mark(key: string): void },
  line: string,
): ControlDecision {
  actions.mark(line);
  if (line === RELEASE) {
    actions.onRelease?.();
    return "consume";
  }
  if (line === HOLD_NEXT) {
    actions.onHoldNext?.();
    return "consume";
  }
  if (line === SET_GEMINI) {
    if (flags.isFirstFinished) {
      return "consume";
    }
    state.waitingSwap ??= { line: SET_GEMINI, reason: "switching", done: Promise.withResolvers<void>() };
    return { later: state.waitingSwap.done.promise };
  }
  if (line === SET_FABLE) {
    const waiting = behindSwap(state, line);
    if (waiting !== undefined) {
      return waiting;
    }
    if (!flags.isSecondStarted) {
      flags.isSecondStarted = true;
      state.waitingSwap = { line: SET_FABLE, reason: "again", done: Promise.withResolvers<void>() };
    }
    return "pass";
  }
  return stopHeldMessages(state, line) ?? "pass";
}

function makeSink(written: string[], mark: (key: string) => void): RelaySink {
  return {
    write: (bytes: Uint8Array): Promise<void> => {
      const text = decoder.decode(bytes);
      written.push(text);
      mark(`wrote:${text.trim()}`);
      return Promise.resolve();
    },
    end: (): void => undefined,
  };
}

function makeScene(hooks?: SceneHooks): Scene {
  const written: string[] = [];
  const emitted: string[] = [];
  const flags = { isFirstFinished: false, isSecondStarted: false };
  const signals = new Map<string, PromiseWithResolvers<void>>();
  const mark = (key: string): void => {
    signals.get(key)?.resolve();
    signals.delete(key);
  };
  const stdoutRelay = createStdoutRelay((bytes: Uint8Array): void => {
    emitted.push(decoder.decode(bytes));
  });
  const openTurn = createOpenTurnWatch(stdoutRelay, { frames: pipeBindings.process.desktop.frames });
  const sink = makeSink(written, mark);
  const state: WaitState = {
    openTurn,
    stdoutRelay,
    sessionId: "s-1",
    activeSwitch: undefined,
    waitingSwap: undefined,
  };
  const relay = createRelay(sink, {
    controlPrefixes: CONTROL_PREFIXES,
    isInitLine: isInitializeControlLine,
    userPrefix: USER_LINE_PREFIX,
    decideUserLine: (line: string): ControlDecision => {
      mark(line);
      return behindSwap(state, line) ?? "pass";
    },
    onUserLine: (text?: string): Uint8Array | undefined => openTurn.onUserLine(text, false),
    onControlLine: (line: string): ControlDecision =>
      decideControlFor(state, flags, { ...hooks, mark }, line),
  });
  return {
    state,
    openTurn,
    written,
    emitted,
    relay,
    finishFirstSwitch: (): void => {
      flags.isFirstFinished = true;
      finishSwapWait(state, SET_GEMINI);
    },
    startSecondSwitch: (): void => {
      flags.isSecondStarted = true;
      state.waitingSwap = { line: SET_FABLE, reason: "again", done: Promise.withResolvers<void>() };
    },
    waitFor: (key: string): Promise<void> => {
      const waiter = Promise.withResolvers<void>();
      signals.set(key, waiter);
      return waiter.promise;
    },
  };
}

async function startScene(hooks?: SceneHooks): Promise<{
  readonly scene: Scene;
  readonly controller: ReadableStreamDefaultController<Uint8Array>;
  readonly pumping: Promise<void>;
}> {
  const scene = makeScene(hooks);
  const opened = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const source = new ReadableStream<Uint8Array>({
    start: (controller: ReadableStreamDefaultController<Uint8Array>): void => opened.resolve(controller),
  });
  return { scene, controller: await opened.promise, pumping: scene.relay.pump(source) };
}

async function releaseFirstAheadOfStop(
  scene: Scene,
  controller: ReadableStreamDefaultController<Uint8Array>,
  waitForSecond?: string,
): Promise<void> {
  // In one chunk, `RELEASE` clears `waitingSwap` and resolves `d1`; its `await host.putWaiting()` yields to
  // `d1.then(putBack)` (which moves released lines into `waiting`), and `carryFrom` then runs `STOP` before
  // `putWaiting` runs as the next turn.
  const stopSeen = scene.waitFor(STOP);
  let secondWritten: Promise<void> | undefined;
  if (waitForSecond !== undefined) {
    secondWritten = scene.waitFor(`wrote:${waitForSecond}`);
  }
  controller.enqueue(encoder.encode(`${RELEASE}\n${STOP}\n`));
  await stopSeen;
  await secondWritten;
}

function resultsForNext(emitted: readonly string[]): readonly string[] {
  return emitted
    .join("")
    .split("\n")
    .filter((line) => line.includes('"user_message_uuid":"next-1"'));
}

test("a Stop queued right after the first of two switches finishes still stops the message released ahead of the second switch", async () => {
  let holder: Scene | undefined;
  const { scene, controller, pumping } = await startScene({
    onRelease: (): void => holder?.finishFirstSwitch(),
  });
  holder = scene;
  const held = scene.waitFor(NEXT);
  controller.enqueue(encoder.encode(`${INITIALIZE}\n${SET_GEMINI}\n${SET_FABLE}\n${NEXT}\n`));
  await held;
  await releaseFirstAheadOfStop(scene, controller, SET_FABLE);
  controller.close();
  await pumping;
  scene.state.waitingSwap?.done.resolve();
  await scene.openTurn.drain();
  const allWritten = scene.written.join("");
  expect(allWritten.indexOf(STOP)).toBeGreaterThan(-1);
  expect(allWritten.indexOf(SET_FABLE)).toBeGreaterThan(allWritten.indexOf(STOP));
  expect(allWritten).not.toContain("next-1");
  expect(resultsForNext(scene.emitted)).toEqual([expect.stringContaining(STOPPED)]);
});

test("a Stop arriving while the second switch holds `waitingSwap` stops a message already released into `waiting`", async () => {
  let holder: Scene | undefined;
  const { scene, controller, pumping } = await startScene({
    onHoldNext: (): void => {
      holder?.finishFirstSwitch();
      holder?.startSecondSwitch();
    },
  });
  holder = scene;
  const held = scene.waitFor(NEXT);
  controller.enqueue(encoder.encode(`${INITIALIZE}\n${SET_GEMINI}\n${NEXT}\n`));
  await held;
  // In one chunk, `HOLD_NEXT` finishes `sw-1` and sets `waitingSwap = SET_FABLE`; its `await host.putWaiting()`
  // yields to `d1.then(putBack)` (putting `NEXT` into `waiting`), and `carryFrom` runs `STOP` before `putWaiting`.
  const stopSeen = scene.waitFor(STOP);
  controller.enqueue(encoder.encode(`${HOLD_NEXT}\n${STOP}\n`));
  await stopSeen;
  controller.close();
  await pumping;
  scene.state.waitingSwap?.done.resolve();
  await scene.openTurn.drain();
  expect(scene.written.join("")).toContain(STOP);
  expect(scene.written.join("")).not.toContain("next-1");
  expect(resultsForNext(scene.emitted)).toEqual([expect.stringContaining(STOPPED)]);
});

test("a Stop arriving after a lone switch finishes and releases its held message still stops that message once", async () => {
  let holder: Scene | undefined;
  const { scene, controller, pumping } = await startScene({
    onRelease: (): void => holder?.finishFirstSwitch(),
  });
  holder = scene;
  const held = scene.waitFor(NEXT);
  controller.enqueue(encoder.encode(`${INITIALIZE}\n${SET_GEMINI}\n${NEXT}\n`));
  await held;
  await releaseFirstAheadOfStop(scene, controller);
  controller.close();
  await pumping;
  await scene.openTurn.drain();
  expect(scene.written.join("")).not.toContain("next-1");
  expect(scene.written.join("")).toContain(STOP);
  expect(resultsForNext(scene.emitted)).toEqual([expect.stringContaining(STOPPED)]);
});

test("a typed user line inserted via relay.insert without `isHeld` is untouched when Stop runs", async () => {
  let holder: Scene | undefined;
  let inserted: Promise<string> | undefined;
  const { scene, controller, pumping } = await startScene({
    onHoldNext: (): void => {
      // Queue `NEXT` without `isHeld` during `HOLD_NEXT`'s yield so `STOP` sees it in `waiting`.
      queueMicrotask((): void => {
        inserted = holder?.relay.insert(NEXT).then((result) => String(result));
      });
    },
  });
  holder = scene;
  const stopSeen = scene.waitFor(STOP);
  controller.enqueue(encoder.encode(`${INITIALIZE}\n${HOLD_NEXT}\n${STOP}\n`));
  await stopSeen;
  expect(await inserted).toBe("written");
  controller.close();
  await pumping;
  expect(scene.written.join("")).toContain(STOP);
  expect(scene.written.join("")).toContain("next-1");
  expect(resultsForNext(scene.emitted)).toEqual([]);
});
