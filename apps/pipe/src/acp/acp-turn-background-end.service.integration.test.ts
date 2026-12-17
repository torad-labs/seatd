import { expect, test } from "bun:test";
import { fixtureBrainOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { announceLaunchSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { createLaunchWitnessDirSync } from "../adapters/host-files/launch-witness-folder.adapter.ts";
import {
  announced,
  announcement,
  answer,
  answered,
  answersTo,
  CONVERSATION,
  replied,
  resultsOf,
  type TranscriptLines,
  transcriptLines,
  written,
} from "./_acp-background-turn-scene.ts";
import { STILL_RUNNING } from "./_acp-background-turn-world.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import {
  createSteerableAgy,
  promptCalls,
  queueFollowUp,
  readStepOf,
  SETTLE_MS,
  type SteerWorld,
  startTurn,
} from "./_acp-steer-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { stringField } from "./acp-json.policy.ts";
import { launchBindingsOf } from "./acp-launch-bindings.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { createWakeupWatchPort } from "./acp-wakeup-watch.adapter.ts";

/*
 * The turn on `agy` that ends at its reply while commands it sent to the background still run, through the real edges
 * that tie it together: the connection's launch witness as a real folder, written as the hook writes it, and `agy`'s
 * transcript as a real file the session's own watcher reads (`acp-wakeup-watch.adapter.ts`). In each, `agy`'s
 * transcript says a command went to the background before its ACP `tool_call` announces it, the order seen with
 * agy 1.5.32. What is checked is what Desktop is shown and what `agy` is given. With the witness the backgrounded
 * call is answered as such and nothing is open at the reply, so the reply ends the turn at once; without it, read
 * from the file, the call stays open and the turn ends once the reply's short settle wait passes.
 */

const NEVER_SETTLES_MS = 600_000;
const SLEEP = "sleep 420";
const STATUS = "git status --short";
const CLEAN = "nothing to commit, working tree clean";
const REPLY = "It runs in the background; I will report when it finishes.";
const BACKGROUNDED = "running as a background task";
/** The first turn's prompt, the backgrounding turn's, and the person's next message. */
const PROMPTS_WITH_NEXT = 3;
/** How often the watcher looks at the transcript besides its directory watch. */
const POLL_MS = 20;
/** The reply's settle wait where the transcript is read from its file, on the system's clock as the watcher is. */
const FILE_SETTLE_MS = 40;

async function removeFolder(root: string): Promise<void> {
  await Bun.$`rm -rf ${root}`.quiet();
}

interface WitnessedTurn {
  readonly world: SteerWorld;
  readonly lines: TranscriptLines;
  /** The hook is asked about the command `agy` will run as `call` and send to the background as `task`. */
  launch(call: string, task: string): void;
}

/** A person's turn on a connection whose launch witness is a real folder under `root`. */
async function witnessedTurn(root: string): Promise<WitnessedTurn> {
  await Bun.$`mkdir -p ${root}`.quiet();
  const dir = createLaunchWitnessDirSync(root, "witness", { hooksJson: "{}", shims: [] });
  const bindings = launchBindingsOf({ dir }, (): void => undefined);
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const agy = createSteerableAgy(firstPrompt, () => ({ kind: "result", result: { stopReason: "end_turn" } }));
  const world = await startTurn(
    { ...agy, connection: { ...agy.connection, bindings } },
    { firstPrompt, canSteerTurns: true, replySettleMs: NEVER_SETTLES_MS },
  );
  return {
    world,
    lines: transcriptLines(),
    launch: (call: string, task: string): void => {
      announceLaunchSync(dir, {
        conversationId: CONVERSATION,
        callId: call,
        names: [call, task],
        command: "",
      });
    },
  };
}

async function close(world: SteerWorld, root: string): Promise<void> {
  world.firstPrompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await Bun.sleep(SETTLE_MS);
  world.stdin.end();
  await world.running;
  await removeFolder(root);
}

test("(d) with the witness, a command the transcript says went to the background before agy announces it is answered so as it is announced, and the turn ends at agy's reply", async () => {
  const root = `/tmp/acp-bg-turn-${crypto.randomUUID()}`;
  const { world, lines, launch } = await witnessedTurn(root);
  try {
    written(world, lines.plan([SLEEP]));
    launch("call-bg", lines.nextTask());
    written(world, lines.background(SLEEP));
    await announced(world, "call-bg", SLEEP);
    await waitUntil(
      () => answersTo(world.harness.emitted, "call-bg").length === 1,
      "the backgrounded call answered",
    );
    const frames = JSON.stringify(world.harness.emitted);
    expect(frames.indexOf(`"id":"call-bg"`)).toBeLessThan(frames.indexOf(BACKGROUNDED));
    await replied(world, lines, REPLY);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    queueFollowUp(world);
    await waitUntil(() => promptCalls(world.agy).length === 2, "the next message given to agy");
    expect(answersTo(world.harness.emitted, "call-bg")).toEqual([expect.stringContaining(BACKGROUNDED)]);
  } finally {
    await close(world, root);
  }
});

test("(d) with the witness, a backgrounded command read while only its step's foreground command is announced is never taken for that one", async () => {
  const root = `/tmp/acp-bg-turn-${crypto.randomUUID()}`;
  const { world, lines, launch } = await witnessedTurn(root);
  try {
    written(world, lines.plan([SLEEP, STATUS]));
    launch("call-bg", lines.nextTask());
    await announced(world, "call-fg", STATUS);
    written(world, lines.background(SLEEP));
    await announced(world, "call-bg", SLEEP);
    answered(world, "call-fg", CLEAN);
    written(world, lines.finish(CLEAN));
    await replied(world, lines, REPLY);
    await waitUntil(() => resultsOf(world.harness.emitted).length === 1, "the turn's end at agy's reply");
    expect(answersTo(world.harness.emitted, "call-fg")).toEqual([expect.stringContaining(CLEAN)]);
    expect(answersTo(world.harness.emitted, "call-bg")).toEqual([expect.stringContaining(BACKGROUNDED)]);
  } finally {
    await close(world, root);
  }
});

/** An `agy` that answers the first prompt at once, and holds every later one open until `held` is answered. */
function agyHoldingLaterPrompts(held: PromiseWithResolvers<AcpAnswer>): FakeAgy {
  let prompts = 0;
  return createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method !== "session/prompt") {
      return { kind: "result", result: {} };
    }
    prompts += 1;
    if (prompts === 1) {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return held.promise;
  });
}

/** What the file test reads back: Desktop's frames and the prompts `agy` was given. */
interface FileWorld {
  readonly emitted: readonly JsonRecord[];
  readonly agy: FakeAgy;
  write(line: string): Promise<void>;
  drawn(text: string): boolean;
  prompts(): number;
}

/** `agy` runs a foreground and a background command in one step; its transcript says so before it announces both. */
async function runBothCommands(world: FileWorld, lines: TranscriptLines): Promise<void> {
  await world.write(lines.plan([SLEEP, STATUS]));
  world.agy.emit(announcement("call-fg", STATUS));
  await waitUntil(() => world.drawn(`"id":"call-fg"`), "the foreground card");
  const task = lines.nextTask();
  await world.write(lines.background(SLEEP));
  await waitUntil(() => world.drawn(task), "the background task read from the file");
  world.agy.emit(announcement("call-bg", SLEEP));
  world.agy.emit(answer("call-fg", CLEAN));
  await world.write(lines.finish(CLEAN));
  world.agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: REPLY } }),
  );
  await waitUntil(() => world.drawn(REPLY), "the reply drawn");
  await world.write(lines.reply(REPLY));
}

test("read from agy's transcript file: two commands of one step, one sent to the background before agy announces it, and the turn ends at agy's reply", async () => {
  const root = `/tmp/acp-bg-turn-${crypto.randomUUID()}`;
  const conversation = stringField(ROSTER_RESULT, "sessionId") ?? "";
  const transcriptPath = `${fixtureBrainOf(root)}/${conversation}/.system_generated/logs/transcript.jsonl`;
  const fileLines: string[] = [];
  const held = Promise.withResolvers<AcpAnswer>();
  const agy = agyHoldingLaterPrompts(held);
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: createWakeupWatchPort(createTranslatorAgyState(root, "session"), { pollMs: POLL_MS }),
  });
  const world: FileWorld = {
    emitted: harness.emitted,
    agy,
    write: async (line: string): Promise<void> => {
      fileLines.push(line);
      await Bun.write(transcriptPath, `${fileLines.join("\n")}\n`);
    },
    drawn: (text: string): boolean => JSON.stringify(harness.emitted).includes(text),
    prompts: (): number => promptCalls(agy).length,
  };
  const lines = transcriptLines();
  await world.write(lines.reply("An earlier reply."));
  const stdin = createLineStream();
  const deps = { ...harness.deps, canSteerTurns: true, replySettleMs: FILE_SETTLE_MS };
  const running = runAcpSession(deps, stdin.iterable);
  try {
    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined, "the session open");
    // A first turn ends on agy's answer; after it, the watcher reads the transcript from its end on.
    stdin.push({ type: "user", uuid: "u-0", message: { role: "user", content: "Hello" } });
    await waitUntil(() => resultsOf(harness.emitted).length === 1, "the first turn's end");
    await Bun.sleep(POLL_MS * 2);
    stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run both" } });
    await waitUntil(() => world.prompts() === 2, "the second prompt given to agy");
    const read = readStepOf(agy, 2);
    if (read.kind !== "user_input" || read.content === undefined) {
      throw new Error("the prompt has no text to read");
    }
    await world.write(lines.read(read.content));
    await runBothCommands(world, lines);
    await waitUntil(
      () => resultsOf(harness.emitted).length === 2,
      "the turn's end at agy's reply, read from the file",
    );
    stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "And then?" } });
    await waitUntil(() => world.prompts() === PROMPTS_WITH_NEXT, "the next message given to agy");
    expect(answersTo(harness.emitted, "call-fg")).toEqual([expect.stringContaining(CLEAN)]);
    expect(answersTo(harness.emitted, "call-bg")).toEqual([expect.stringContaining(STILL_RUNNING)]);
  } finally {
    held.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await Bun.sleep(SETTLE_MS);
    stdin.end();
    await running;
    await removeFolder(root);
  }
});
