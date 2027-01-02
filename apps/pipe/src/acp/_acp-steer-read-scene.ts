import { runAgyDesktop } from "../stream/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { createStartGate, openingAfter, type StartGate, type StartHold } from "./_acp-start-hold.ts";
import { promptCalls, promptTextOf, readStepOf } from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpSessionDeps, AgentAnswer, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";

/*
 * The scene the steered-message read tests share, on the real translator with only its edges faked. A message given to
 * an `agy` mid-turn joins that turn: `agy` reads it when the step it is in ends, which its transcript shows as a step
 * of its own (`read`), and every message of the turn is answered with the turn's end, a stop included. Each start of
 * `agy` gives the next of the list, so an `agy` that exits is followed by another, as a relaunch resuming the
 * conversation is, and may open slowly (`holdNextStart`).
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
const END_TURN: AgentAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };
/** Turns of the event loop with nothing new that count as the translator having done all it will. */
const QUIET_TURNS = 5;
const MAX_TURNS = 5000;

interface SeenAgy {
  readonly agy: FakeAgy;
  /** The prompts, by number, whose turn ends before `agy` is given them. */
  readonly ungiven: Set<number>;
  /** `agy` ends the turn its prompt number `nth` (from 1) is in with `answer`. */
  finish(nth: number, answer: AgentAnswer): void;
  /** `agy` exits: the turn it is in ends unanswered, and nothing more comes of it. */
  exit(): void;
}

function seenAgy(): SeenAgy {
  /** The turn each prompt went in, in the order given. */
  const turns: PromiseWithResolvers<AgentAnswer>[] = [];
  let running: PromiseWithResolvers<AgentAnswer> | undefined;
  const ungiven = new Set<number>();
  const settle = (turn: PromiseWithResolvers<AgentAnswer> | undefined, answer: AgentAnswer): void => {
    if (running === turn) {
      running = undefined;
    }
    turn?.resolve(answer);
  };
  const base = createFakeAgy((method, _params, self) => {
    if (method === "open" || method === "reopen") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "prompt") {
      return { kind: "result", result: {} };
    }
    running ??= Promise.withResolvers<AgentAnswer>();
    turns.push(running);
    if (turns.length === 1) {
      self.emit(
        updateOf({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking." },
        }),
      );
    }
    const nth = turns.length;
    return running.promise.then((answer): AgentAnswer => {
      if (ungiven.has(nth)) {
        return { ...answer, isUngiven: true };
      }
      return answer;
    });
  });
  const agy: FakeAgy = {
    ...base,
    connection: {
      ...base.connection,
      stop: (): void => {
        base.connection.stop();
        settle(running, CANCELLED);
      },
    },
  };
  return {
    agy,
    ungiven,
    finish: (nth: number, answer: AgentAnswer): void => settle(turns[nth - 1], answer),
    exit: (): void => {
      settle(running, { kind: "ended" });
      agy.closeIncoming();
    },
  };
}

interface ReadScene {
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  readonly running: Promise<void>;
  readonly agys: readonly SeenAgy[];
  /** `agy` number `at` (from 0) writes that it read its `nth` prompt, and the translator sees the step. */
  read(at: number, nth: number): void;
  /** `agy`'s transcript shows a step of its own. */
  step(step: WakeupTranscriptStep): void;
  /** The person sends a typed message. */
  send(uuid: string, text: string): void;
  /** Desktop sends a message line with fields of its own (an origin, the inbox's mark). */
  sendLine(line: JsonRecord): void;
  /** Desktop sends a control request and the translator answers it. */
  control(id: string, request: JsonRecord): Promise<JsonRecord | undefined>;
  /** The next start of an `agy` after the first waits, once begun, until the hold is released. */
  holdNextStart(): StartHold;
  /** The next start of an `agy` throws. */
  failNextStart(): void;
  /** The event loop turns until the translator does nothing more. */
  quiet(): Promise<void>;
  /** When Desktop is next sent a line `isIt` names, `then` runs at that same instant, as `agy` writing a step does. */
  atLine(isIt: (line: JsonRecord) => boolean, then: () => void): void;
  end(): Promise<void>;
}

function observed(harness: SessionHarness, agys: readonly SeenAgy[]): string {
  const calls = agys.reduce((count, seen) => count + seen.agy.calls.length, 0);
  return [harness.emitted.length, harness.transcriptLines.length, calls].join("/");
}

async function quietOf(harness: SessionHarness, agys: readonly SeenAgy[]): Promise<void> {
  let last = observed(harness, agys);
  let quiet = 0;
  for (let turn = 0; turn < MAX_TURNS && quiet < QUIET_TURNS; turn += 1) {
    await Bun.sleep(0);
    const now = observed(harness, agys);
    if (now === last) {
      quiet += 1;
    } else {
      quiet = 0;
      last = now;
    }
  }
}

/** A line of Desktop's a test waits for, and what runs at the instant it is sent. */
interface AwaitedLine {
  isIt(line: JsonRecord): boolean;
  run(): void;
}

/**
 * The translator's edges for a scene: Desktop's lines, each checked against the line awaited (`awaiting.line`), and
 * each start of `agy` the next of `agys`, once `gate` lets it open.
 */
function sceneDeps(
  harness: SessionHarness,
  agys: readonly SeenAgy[],
  edges: {
    readonly awaiting: { line: AwaitedLine | undefined };
    readonly gate: StartGate;
    readonly failing: { isNext: boolean };
  },
): AcpSessionDeps {
  let starts = 0;
  return {
    ...harness.deps,
    writeLine: (line: JsonRecord): void => {
      harness.deps.writeLine(line);
      const awaited = edges.awaiting.line;
      if (awaited?.isIt(line) === true) {
        edges.awaiting.line = undefined;
        awaited.run();
      }
    },
    startAgy: (...args: Parameters<AcpSessionDeps["startAgy"]>): ReturnType<AcpSessionDeps["startAgy"]> => {
      if (edges.failing.isNext) {
        edges.failing.isNext = false;
        throw new Error("agy could not be started");
      }
      starts += 1;
      const next = agys[starts - 1];
      if (starts === 1 || next === undefined) {
        return harness.deps.startAgy(...args);
      }
      const start = openingAfter(() => ({ connection: next.agy.connection, reason: "" }), edges.gate.pass);
      return start(...args);
    },
  };
}

/**
 * A session given `uuid`'s message `text` as its first turn, on the first of `count` `agy`s, which has it; its
 * transcript watched unless `watched` is false.
 */
async function startReadScene(
  count: number,
  first: { readonly uuid: string; readonly text: string },
  watched = true,
): Promise<ReadScene> {
  const agys = Array.from({ length: count }, seenAgy);
  const [opener] = agys;
  if (opener === undefined) {
    throw new Error("a scene needs an agy");
  }
  const wakeup = createFakeWakeupWatch();
  // With no transcript found, no read of `agy`'s is seen.
  const harness = createSessionHarness({
    argv: [MODEL_ARG],
    agy: opener.agy,
    ...(watched && { wakeupWatch: wakeup.port }),
  });
  const awaiting: { line: AwaitedLine | undefined } = { line: undefined };
  const gate = createStartGate();
  const failing = { isNext: false };
  const deps = sceneDeps(harness, agys, { awaiting, gate, failing });
  const stdin = createLineStream();
  const running = runAgyDesktop(deps, stdin.iterable);
  const scene: ReadScene = {
    harness,
    stdin,
    running,
    agys,
    read: (at: number, nth: number): void => {
      const seen = agys[at];
      if (seen !== undefined) {
        wakeup.emit(readStepOf(seen.agy, nth));
      }
    },
    step: (step: WakeupTranscriptStep): void => wakeup.emit(step),
    send: (uuid: string, text: string): void =>
      stdin.push({ type: "user", uuid, message: { role: "user", content: text } }),
    sendLine: (line: JsonRecord): void => stdin.push({ type: "user", ...line }),
    control: async (id: string, request: JsonRecord): Promise<JsonRecord | undefined> => {
      stdin.push(controlLine(id, request));
      await waitUntil(() => findControlReply(harness.emitted, id) !== undefined, `the answer to ${id}`);
      return findControlReply(harness.emitted, id);
    },
    holdNextStart: (): StartHold => gate.hold(),
    failNextStart: (): void => {
      failing.isNext = true;
    },
    quiet: (): Promise<void> => quietOf(harness, agys),
    atLine: (isIt: (line: JsonRecord) => boolean, then: () => void): void => {
      awaiting.line = { isIt, run: then };
    },
    end: async (): Promise<void> => {
      stdin.end();
      await running;
    },
  };
  await scene.control("init-1", { subtype: "initialize" });
  scene.send(first.uuid, first.text);
  await waitUntil(() => promptCalls(opener.agy).length === 1, "the first message given to agy");
  scene.read(0, 1);
  await scene.quiet();
  return scene;
}

/** The scene's `agy` number `at`, from 0. */
function agyAt(scene: ReadScene, at: number): SeenAgy {
  const seen = scene.agys[at];
  if (seen === undefined) {
    throw new Error(`the scene has no agy ${at}`);
  }
  return seen;
}

/** How many prompts, to any `agy`, gave `text`. */
function givenCount(scene: ReadScene, text: string): number {
  return scene.agys
    .flatMap((seen) => promptCalls(seen.agy).map((_, at) => promptTextOf(seen.agy, at + 1)))
    .filter((given) => given.includes(text)).length;
}

/** The body of Desktop's answer to a control request. */
function answerOf(reply: JsonRecord | undefined): JsonRecord | undefined {
  return recordField(recordField(reply, "response"), "response");
}

/** How many times `agy` was asked to stop. */
function stopsOf(seen: SeenAgy): number {
  return seen.agy.calls.filter((call) => call.method === "stop").length;
}

/** How many turns Desktop was given a result for. */
function resultCount(scene: ReadScene): number {
  return scene.harness.emitted.filter((line) => line.type === "result").length;
}

export type { ReadScene, SeenAgy };
export { agyAt, answerOf, CANCELLED, END_TURN, givenCount, resultCount, startReadScene, stopsOf };
