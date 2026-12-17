import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  type LineStream,
  parsedRecord,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionDeps, JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The scene the steered-message read tests share, on the real translator with only its edges faked. Each `agy` handles
 * a message given mid-step as agy 1.5.32 was seen to: the prompt it was steered into is answered `end_turn` at once,
 * the new one is read only when the step it is in ends, which its transcript shows as a step of its own (`read`), and a
 * `session/cancel` answers the running prompt `cancelled`. Each start of `agy` gives the next of the list, so an `agy`
 * that exits is followed by another, as a relaunch resuming the conversation is.
 */

const MODEL_ARG = "--model=claude-antigravity--gem-4-neon";
const END_TURN: AcpAnswer = { kind: "result", result: { stopReason: "end_turn" } };
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };
const READ_NOTE =
  "<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-17T06:49:04-06:00.\n</ADDITIONAL_METADATA>";
/** Turns of the event loop with nothing new that count as the translator having done all it will. */
const QUIET_TURNS = 5;
const MAX_TURNS = 5000;

interface SeenAgy {
  readonly agy: FakeAgy;
  /** `agy` ends its prompt number `nth` (from 1) with `answer`. */
  finish(nth: number, answer: AcpAnswer): void;
  /** `agy` exits: the prompt it runs ends unanswered, and its channel closes. */
  exit(): void;
}

function promptsOf(agy: FakeAgy): readonly JsonRecord[] {
  return agy.calls.filter((call) => call.method === "session/prompt").map((call) => call.params);
}

function promptTextOf(agy: FakeAgy, nth: number): string {
  return arrayField(promptsOf(agy)[nth - 1], "prompt")
    .filter(isJsonRecord)
    .filter((block) => block.type === "text")
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

/** The step `agy` writes when it reads its `nth` prompt, in a real one's shape. */
function readStepOf(agy: FakeAgy, nth: number): WakeupTranscriptStep {
  return {
    kind: "user_input",
    content: `<USER_REQUEST>\n${promptTextOf(agy, nth)}\n</USER_REQUEST>\n${READ_NOTE}`,
  };
}

function seenAgy(): SeenAgy {
  const answers: PromiseWithResolvers<AcpAnswer>[] = [];
  let running: PromiseWithResolvers<AcpAnswer> | undefined;
  const settle = (prompt: PromiseWithResolvers<AcpAnswer> | undefined, answer: AcpAnswer): void => {
    if (prompt !== undefined && running === prompt) {
      running = undefined;
    }
    prompt?.resolve(answer);
  };
  const base = createFakeAgy((method, _params, self) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    const prompt = Promise.withResolvers<AcpAnswer>();
    answers.push(prompt);
    settle(running, END_TURN);
    running = prompt;
    if (answers.length === 1) {
      self.emit(
        updateEnvelope({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking." },
        }),
      );
    }
    return prompt.promise;
  });
  const agy: FakeAgy = {
    ...base,
    connection: {
      ...base.connection,
      notify: (method: string, params: JsonRecord): boolean => {
        if (method === "session/cancel") {
          settle(running, CANCELLED);
        }
        return base.connection.notify(method, params);
      },
      notifyFlushed: (method: string, params: JsonRecord): Promise<boolean> =>
        Promise.resolve(agy.connection.notify(method, params)),
    },
  };
  return {
    agy,
    finish: (nth: number, answer: AcpAnswer): void => settle(answers[nth - 1], answer),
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
 * each start of `agy` the next of `agys`.
 */
function sceneDeps(
  harness: SessionHarness,
  agys: readonly SeenAgy[],
  awaiting: { line: AwaitedLine | undefined },
): AcpSessionDeps {
  let starts = 0;
  return {
    ...harness.deps,
    writeLine: (line: JsonRecord): void => {
      harness.deps.writeLine(line);
      const awaited = awaiting.line;
      if (awaited?.isIt(line) === true) {
        awaiting.line = undefined;
        awaited.run();
      }
    },
    canSteerTurns: true,
    startAgy: async (
      ...args: Parameters<AcpSessionDeps["startAgy"]>
    ): ReturnType<AcpSessionDeps["startAgy"]> => {
      starts += 1;
      const next = agys[starts - 1];
      if (starts === 1 || next === undefined) {
        return await harness.deps.startAgy(...args);
      }
      return { connection: next.agy.connection, reason: "" };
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
  // With no transcript watched, as with `--agy-reads=off` or none found, no read of `agy`'s is seen.
  const harness = createSessionHarness({
    argv: [MODEL_ARG],
    agy: opener.agy,
    ...(watched && { wakeupWatch: wakeup.port }),
  });
  const awaiting: { line: AwaitedLine | undefined } = { line: undefined };
  const deps = sceneDeps(harness, agys, awaiting);
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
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
  await waitUntil(() => promptsOf(opener.agy).length === 1, "the first message given to agy");
  scene.read(0, 1);
  await scene.quiet();
  return scene;
}

function isEchoOf(uuid: string): (line: JsonRecord) => boolean {
  return (line: JsonRecord): boolean => line.type === "user" && line.isReplay === true && line.uuid === uuid;
}

/** The uuids of the messages Desktop was shown as taken in, in the order shown. */
function echoesOf(scene: ReadScene): readonly (string | undefined)[] {
  return scene.harness.emitted
    .filter((line) => line.type === "user" && line.isReplay === true)
    .map((line) => stringField(line, "uuid"));
}

/** What Desktop was sent, each line reduced to what these tests follow: echoes, results and session states. */
function shownOf(scene: ReadScene): readonly string[] {
  return scene.harness.emitted.flatMap((line): string[] => {
    if (line.type === "user" && line.isReplay === true) {
      return [`echo ${stringField(line, "uuid")}`];
    }
    if (line.type === "result") {
      return [
        `result ${stringField(line, "user_message_uuid")} ${stringField(line, "stop_reason") ?? "error"}`,
      ];
    }
    return [];
  });
}

function queueRecordsOf(scene: ReadScene): readonly string[] {
  return scene.harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((line): line is JsonRecord => line?.type === "queue-operation")
    .map((line) => `${stringField(line, "operation")} ${stringField(line, "commandUuid")}`);
}

export type { ReadScene, SeenAgy };
export {
  CANCELLED,
  END_TURN,
  echoesOf,
  isEchoOf,
  promptsOf,
  promptTextOf,
  queueRecordsOf,
  readStepOf,
  shownOf,
  startReadScene,
};
