import { afterAll, expect, test } from "bun:test";
import { endOwned, own, ownFolder } from "../../acp/_acp-owned-processes.ts";
import { createAgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { type ManualPipeTimer, manualPipeTimer } from "../../pipe/_manual-pipe-timer.ts";
import { leftInBackground } from "./_agy-pipe-records.ts";
import { AgyPipe } from "./agy-pipe.service.ts";
import type { AgyEvent, AgyHookEvent, AgyPipeDeps, AgyProgram } from "./agy-pipe.types.ts";
import { startAgyProcess } from "./agy-process.adapter.ts";

afterAll(endOwned);
const LATER = 30_000;
const STEP = 2;
const CONVERSATION = "conversation-1";
const QUOTA = 'echo \'AGY_ERROR: {"short_error":"Individual quota reached","retryable":false}\' >&2';
const ERROR = 'echo \'{"event":"result","result":{"status":"ERROR","error":"broken"}}\'';
const DONE = 'echo \'{"event":"result","result":{"status":"SUCCESS"}}\'';

interface Scene {
  readonly pipe: AgyPipe;
  readonly timer: ManualPipeTimer;
  readonly first: AgyProgram;
  readonly input: Promise<string>;
  readonly resumed: Promise<string>;
  readonly notice: Promise<string>;
}

/** A real child holds the native pipes open. Its successor reports the conversation and the actual first line. */
async function start(onInput = ""): Promise<Scene> {
  const root = `/tmp/agy-delivery-${crypto.randomUUID()}`;
  ownFolder(root);
  const binary = `${root}/agy`;
  await Bun.write(
    binary,
    `#!/bin/sh
echo '{"event":"init","conversation_id":"${CONVERSATION}","init":{"model":"gemini-4-neon"}}'
read -r line || exit 1
case "$*" in
  *--conversation*) echo "resume $* $line" >&2; ${DONE} ;;
  *) echo "start $line" >&2; ${onInput || ":"} ;;
esac
read -r next
`,
  );
  await Bun.$`chmod 700 ${binary}`.quiet();
  const timer = manualPipeTimer();
  const notice = Promise.withResolvers<string>();
  const input = Promise.withResolvers<string>();
  const resumed = Promise.withResolvers<string>();
  const children = createAgyChildren((): void => undefined);
  own(() => children.endAll());
  const onWords = (line: string): void => {
    if (line.startsWith("resume ")) {
      resumed.resolve(line);
    } else if (line.startsWith("start ")) {
      input.resolve(line);
    }
  };
  const pipe = new AgyPipe(
    {
      start: (started: Parameters<AgyPipeDeps["start"]>[0]): AgyProgram =>
        startAgyProcess({ binary, env: {}, folders: [], children, onWords }, started),
      retryPasswordStore: (): Promise<boolean> => Promise.resolve(false),
      readTranscript: (): Promise<void> => Promise.resolve(),
      stopCommands: (): void => undefined,
      commandEnds: (): Promise<boolean> => Promise.resolve(false),
      onEffortRefused: (): void => undefined,
      tell: (event: AgyEvent): void => {
        if (event.kind === "text") {
          notice.resolve(event.text);
        }
      },
      onLost: (): void => undefined,
      log: (): void => undefined,
    },
    {},
    timer,
  );
  own(() => pipe.close());
  await pipe.open(undefined);
  const first = pipe.runner.program;
  if (first === undefined) {
    throw new Error("no child");
  }
  return { pipe, timer, first, input: input.promise, resumed: resumed.promise, notice: notice.promise };
}

async function hook({ pipe, first }: Scene, event: AgyHookEvent): Promise<JsonRecord | undefined> {
  let reply: JsonRecord | undefined;
  pipe.hook({
    event,
    conversation: CONVERSATION,
    root: CONVERSATION,
    process: first.id,
    call: undefined,
    step: undefined,
    isIdle: false,
    gone: first.exited,
    answer: (answer: JsonRecord): void => {
      reply = answer;
    },
  });
  await pipe.chain;
  return reply;
}

async function background(onInput = ""): Promise<Scene> {
  const scene = await start(onInput);
  const { pipe, input } = scene;
  const opening = pipe.send({ text: "watch this build" });
  await input;
  pipe.step(leftInBackground(STEP, "task-2"));
  await hook(scene, "Stop");
  await opening;
  return scene;
}

function complete(pipe: AgyPipe): void {
  pipe.step({
    kind: "wakeup_message",
    stepIndex: STEP,
    sender: "task-2",
    taskId: "task-2",
    status: "completed",
    summary: "",
  });
}

test("a wakeup only in the transcript releases the last task and only unclaimed input resumes", async () => {
  const { pipe, timer, first, resumed } = await background();
  const next = pipe.send({ text: "continue" });
  timer.advance(LATER);
  await pipe.chain;
  expect(first.isOver()).toBe(false);
  complete(pipe);
  timer.advance(LATER);
  await pipe.chain;
  const line = await resumed;
  expect(first.isOver()).toBe(true);
  expect(line).toContain(`--conversation ${CONVERSATION}`);
  expect(line).toContain('"text":"continue"');
  expect((await next).kind).toBe("done");
});

test("a hook that took the message keeps its owner during a long answer", async () => {
  const scene = await background();
  const { pipe, timer, first } = scene;
  complete(pipe);
  const next = pipe.send({ text: "continue" });
  expect(await hook(scene, "PreInvocation")).toMatchObject({ injectSteps: [{ userMessage: "continue" }] });
  timer.advance(LATER);
  await pipe.chain;
  expect(first.isOver()).toBe(false);
  pipe.stop();
  expect((await next).kind).toBe("stopped");
});

test("withdrawn input stays withdrawn even if the previous hook never returns", async () => {
  const { pipe, timer, first } = await background();
  complete(pipe);
  const answer = pipe.send({ uuid: "original", text: "withdrawn" });
  expect(pipe.intake.recall("original")).toBe(true);
  pipe.stop();
  timer.advance(LATER);
  await pipe.chain;
  expect((await answer).kind).toBe("stopped");
  expect(first.isOver()).toBe(false);
});

test("Stop releases a waiting change even if no prompt can enter until it does", async () => {
  const { pipe, timer, input, first } = await start();
  const answer = pipe.send({ text: "never reaches a hook" });
  await input;
  const applied = Promise.withResolvers<void>();
  pipe.turn.atIdle(applied.resolve);
  pipe.stop();
  expect((await answer).kind).toBe("stopped");
  timer.advance(LATER);
  await pipe.chain;
  expect(Bun.peek.status(applied.promise)).toBe("fulfilled");
  await first.exited;
});

test("a lone terminal record fences the process before its late counterpart can reach new input", async () => {
  for (const [early, late, message] of [
    [QUOTA, ERROR, "Individual quota reached"],
    [ERROR, QUOTA, "broken"],
  ] as const) {
    const { pipe, first, resumed } = await start(`finish() { ${late}; exit 0; }; trap finish INT; ${early}`);
    const answer = await pipe.send({ text: "first" });
    expect(answer).toMatchObject({ kind: "failed", message, canRetry: false });
    const next = pipe.send({ text: "next" });
    expect(await resumed).toContain('"text":"next"');
    expect(first.isOver()).toBe(true);
    expect((await next).kind).toBe("done");
  }
});

test("an unpaired terminal leaves a running command with its owner and releases queued input at completion", async () => {
  const { first, pipe, notice, resumed } = await background(`read -r trigger; ${QUOTA}`);
  const next = pipe.send({ text: "new input" });
  first.say("trigger\n");
  expect(await notice).toContain("Individual quota reached");
  await pipe.chain;
  expect(first.isOver()).toBe(false);
  complete(pipe);
  expect(await resumed).toContain('"text":"new input"');
  expect(first.isOver()).toBe(true);
  expect((await next).kind).toBe("done");
});
