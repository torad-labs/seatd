import { expect, test } from "bun:test";
import { FABLE, GEMINI, inputOf, PERMISSION_ANSWER, SET_FABLE } from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { until } from "./_pipe-scene.ts";
import {
  type AnswerScene,
  answersTo,
  echoOf,
  modelOf,
  NEXT,
  NEXT_WORDS,
  onClaudeSession,
  type RunningTranslator,
  resultFor,
  resultsFor,
  TO_ARGON,
  TO_GEMINI,
} from "./_pipe-switch-answer-scene.ts";

/*
 * What a person sees while the program started for a model switch has not yet answered it (32-pipe-seats.md section
 * 2.1), through the whole launcher with the production translator, whose `agy` answers which model it opens on only
 * when the test lets it. Messages and other switches wait for the answer; Desktop's other requests and answers go on
 * to the new program meanwhile, so a Stop is answered and each turn still gets one result. A Stop does not withdraw a
 * message held for the answer: it runs once the switch is answered, wherever the answer leaves the session. Desktop
 * closing its input, a stop signal, a new program that ends before it answers, or a switch whose program before is
 * itself a translator each leave one honest outcome.
 */

const SECOND = 2;
const THIRD = 3;
const FOURTH = 4;
const SIGTERM_EXIT = 143;
const PAUSE_MS = 25;
const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';
const CONTEXT_ASK =
  '{"type":"control_request","request_id":"ctx-1","request":{"subtype":"get_context_usage"}}';
const FABLE_REFUSAL =
  '{"type":"control_response","response":{"subtype":"error","request_id":"r-fable","error":"Claude Fable is not available"}}';
const PARTIAL = '{"type":"system","subtype":"status","status":"opening"}';
/** Desktop's answer to a switch whose new program ended before it answered. */
const ENDED_UNANSWERED = "stopped before it took the switch, so the model was not changed";
const SET_MODEL_COMMAND: Readonly<Record<string, string>> = {
  id: "c-1",
  kind: "pipeSetModel",
  model: GEMINI,
};

/** The translator started `index`-th has read the switch `requestId`, and has not answered it. */
async function opening(scene: AnswerScene, requestId: string, index = 0): Promise<RunningTranslator> {
  await until(
    () => inputOf(scene.translators[index]?.process).includes(`"${requestId}"`),
    "the new program read the switch",
  );
  const translator = scene.translators[index];
  if (translator === undefined) {
    throw new Error("no translator read the switch");
  }
  return translator;
}

/** Plain Claude, started again, answers the next message, and Desktop reads its result. */
async function claudeAnswersNext(scene: AnswerScene, restarted: FakeProcess | undefined): Promise<void> {
  await until(() => inputOf(restarted).includes(NEXT_WORDS), "the next message reached plain Claude");
  restarted?.say(echoOf("next-1"));
  restarted?.say(resultFor("next-1"));
  await until(() => resultsFor(scene.seen(), "next-1").length > 0, "Desktop read plain Claude's answer");
}

/** A switch the new program takes runs the next message itself; one it refuses leaves it to plain Claude. */
const SWITCHES = [
  { takes: "takes", line: TO_GEMINI, id: "to-gemini", prompts: 1 },
  { takes: "refuses", line: TO_ARGON, id: "to-argon", prompts: 0 },
] as const;

for (const asked of SWITCHES) {
  test(`Stop while a new program that ${asked.takes} the switch has not answered is answered once, and each turn gets one result`, async () => {
    const gate = Promise.withResolvers<void>();
    await onClaudeSession(
      async (scene) => {
        const { host, seen, translators } = scene;
        host.send(`${asked.line}\n${NEXT}\n`);
        const translator = await opening(scene, asked.id);
        host.send(`${STOP}\n`);
        await until(
          () => inputOf(translator.process).includes('"stop-1"'),
          "Stop went on to the new program",
        );
        const hasNextWaited = !inputOf(translator.process).includes(NEXT_WORDS);
        gate.resolve();
        await until(() => answersTo(seen(), asked.id).length > 0, "Desktop heard the switch's answer");
        if (asked.takes === "refuses") {
          await until(() => host.started.length === THIRD, "plain Claude started again");
          await claudeAnswersNext(scene, host.started[2]);
        } else {
          await until(() => resultsFor(seen(), "next-1").length > 0, "the next message ran on the new model");
        }
        expect(hasNextWaited).toBe(true);
        expect(translators[0]?.prompts).toHaveLength(asked.prompts);
        expect(answersTo(seen(), "stop-1")).toEqual(["success"]);
        expect(answersTo(seen(), asked.id)).toHaveLength(1);
        expect(resultsFor(seen(), "next-1")).toHaveLength(1);
        await translators.at(-1)?.stop();
        host.started.at(-1)?.end({ code: 0, signal: undefined });
        expect(await scene.running).toBe(0);
      },
      { gate: gate.promise },
    );
  });
}

test("while the new program has not answered the switch, Desktop's other requests and answers reach it and messages wait", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, seen, translators } = scene;
      host.send(`${TO_GEMINI}\n${NEXT}\n`);
      const translator = await opening(scene, "to-gemini");
      host.send(`${CONTEXT_ASK}\n${PERMISSION_ANSWER}\n`);
      await until(
        () =>
          inputOf(translator.process).includes('"ctx-1"') && inputOf(translator.process).includes('"ask-1"'),
        "Desktop's request and answer reached the new program",
      );
      const hasNextWaited = !inputOf(translator.process).includes(NEXT_WORDS);
      gate.resolve();
      await until(() => translator.prompts.length === 1, "the next message ran once the switch was taken");
      expect(hasNextWaited).toBe(true);
      expect(answersTo(seen(), "to-gemini")).toEqual(["success"]);
      expect(translator.prompts[0]).toContain(NEXT_WORDS);
      await translators[0]?.stop();
      host.started[1]?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { gate: gate.promise },
  );
});

test("Desktop closing its input while the switch waits for its answer leaves the waiting message said unsent, and the session ends", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, seen, translators } = scene;
      host.send(`${TO_ARGON}\n${NEXT}\n`);
      const translator = await opening(scene, "to-argon");
      host.close();
      await until(() => resultsFor(seen(), "next-1").length > 0, "Desktop heard of the waiting message");
      gate.resolve();
      await until(() => answersTo(seen(), "to-argon").length > 0, "Desktop heard the switch's answer");
      await translators[0]?.stop();
      translator.process.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
      expect(host.started).toHaveLength(SECOND);
      expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining('"is_error":true')]);
      expect(inputOf(translator.process)).not.toContain(NEXT_WORDS);
    },
    { gate: gate.promise },
  );
});

test("a stop signal while the switch waits for its answer ends the session once, starting nothing more", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, seen } = scene;
      host.send(`${TO_ARGON}\n${NEXT}\n`);
      const translator = await opening(scene, "to-argon");
      scene.signal("SIGTERM");
      await until(() => translator.process.signals.includes("SIGTERM"), "the new program was told to stop");
      gate.resolve();
      expect(await scene.running).toBe(SIGTERM_EXIT);
      expect(host.started).toHaveLength(SECOND);
      expect(answersTo(seen(), "to-argon")).toHaveLength(1);
      expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining('"is_error":true')]);
      expect(inputOf(translator.process)).not.toContain(NEXT_WORDS);
    },
    { gate: gate.promise },
  );
});

test("a switch away from a translator that the new program refuses starts the translator again, and the next message runs there", async () => {
  await onClaudeSession(
    async (scene) => {
      const { host, seen, translators } = scene;
      host.send(`${SET_FABLE}\n${NEXT}\n`);
      await until(() => inputOf(host.started[1]).includes('"r-fable"'), "plain Claude read the switch");
      const [, native] = host.started;
      native?.say(FABLE_REFUSAL);
      await until(() => translators[1]?.prompts.length === 1, "the next message ran on the translator again");
      expect(answersTo(seen(), "r-fable")).toEqual(["error Claude Fable is not available"]);
      expect(host.started).toHaveLength(THIRD);
      expect(host.started[2]?.argv).toContain("--acp");
      expect(modelOf(host.started[2])).toBe(GEMINI);
      expect(translators[1]?.prompts[0]).toContain(NEXT_WORDS);
      expect(inputOf(native)).not.toContain(NEXT_WORDS);
      await until(() => resultsFor(seen(), "next-1").length > 0, "Desktop read the translator's answer");
      expect(resultsFor(seen(), "next-1")).toHaveLength(1);
      await translators[1]?.stop();
      host.started[2]?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { on: GEMINI },
  );
});

test("a daemon set-model while the switch waits for its answer waits too, then switches from where the answer left the session", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, daemon, seen, translators } = scene;
      host.send(`${TO_ARGON}\n`);
      const refusing = await opening(scene, "to-argon");
      daemon.offer({ ok: true, result: { control: SET_MODEL_COMMAND } });
      await Bun.sleep(PAUSE_MS);
      const hasControlWaited = !inputOf(refusing.process).includes("seatd-pipe-set-model");
      gate.resolve();
      await until(() => host.started.length === FOURTH, "the daemon's switch started its program");
      await until(
        () => daemon.requests("pipeInput").some((each) => each.args.controlResult !== undefined),
        "the daemon heard how its switch ended",
      );
      const report = daemon.requests("pipeInput").find((each) => each.args.controlResult !== undefined);
      expect(hasControlWaited).toBe(true);
      expect(answersTo(seen(), "to-argon")).toHaveLength(1);
      expect(modelOf(host.started[2])).not.toBe(GEMINI);
      expect(modelOf(host.started[3])).toBe(GEMINI);
      expect(report?.args.controlResult).toMatchObject({ id: "c-1", ok: true });
      expect(seen().some((line) => line.includes("seatd-pipe-set-model"))).toBe(false);
      await translators.at(-1)?.stop();
      host.started[3]?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { gate: gate.promise, hasSeatdLines: true, hasPipeControl: true },
  );
});

test("a new program that writes some output and ends before it answers the switch goes back as a refusal does", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, seen } = scene;
      host.send(`${TO_GEMINI}\n${NEXT}\n`);
      const translator = await opening(scene, "to-gemini");
      // The translator stops reading and writing before `agy` may answer; its process then says a line and ends.
      const stopping = translator.stop();
      gate.resolve();
      await stopping;
      translator.process.say(PARTIAL);
      translator.process.end({ code: 1, signal: undefined });
      await until(() => host.started.length === THIRD, "plain Claude started again");
      await claudeAnswersNext(scene, host.started[2]);
      expect(seen()).toContain(PARTIAL);
      expect(answersTo(seen(), "to-gemini")).toEqual([expect.stringContaining(ENDED_UNANSWERED)]);
      expect(modelOf(host.started[2])).toBe(FABLE);
      expect(resultsFor(seen(), "next-1")).toHaveLength(1);
      host.started[2]?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { gate: gate.promise },
  );
});

test("a second switch whose new program ends before it answers goes back to the program the first switch started", async () => {
  await onClaudeSession(async (scene) => {
    const { host, seen, translators } = scene;
    host.send(`${TO_GEMINI}\n`);
    await until(() => answersTo(seen(), "to-gemini").length > 0, "the first switch was taken");
    host.send(`${SET_FABLE}\n${NEXT}\n`);
    await until(() => inputOf(host.started[2]).includes('"r-fable"'), "plain Claude read the second switch");
    host.started[2]?.end({ code: 1, signal: undefined });
    await until(
      () => translators[1]?.prompts.length === 1,
      "the next message ran on the first switch's model",
    );
    expect(answersTo(seen(), "to-gemini")).toEqual(["success"]);
    expect(answersTo(seen(), "r-fable")).toEqual([expect.stringContaining(ENDED_UNANSWERED)]);
    expect(host.started).toHaveLength(FOURTH);
    expect(modelOf(host.started[3])).toBe(GEMINI);
    expect(translators[1]?.prompts[0]).toContain(NEXT_WORDS);
    expect(inputOf(host.started[2])).not.toContain(NEXT_WORDS);
    await translators[1]?.stop();
    host.started[3]?.end({ code: 0, signal: undefined });
    expect(await scene.running).toBe(0);
  });
});
