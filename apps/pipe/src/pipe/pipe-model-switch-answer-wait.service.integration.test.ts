import { expect, test } from "bun:test";
import { FABLE, GEMINI, inputOf, PERMISSION_ANSWER, SET_FABLE } from "./_pipe-clear-scene.ts";
import { mcpReplyLine, parseSentMcp } from "./_pipe-desktop-call-scene.ts";
import { until } from "./_pipe-scene.ts";
import {
  type AnswerScene,
  answersTo,
  NEXT,
  NEXT_WORDS,
  onClaudeSession,
  resultsFor,
  TO_ARGON,
  TO_GEMINI,
} from "./_pipe-switch-answer-scene.ts";
import { modelOf, type RunningTranslator } from "./_pipe-switch-bridge.ts";

/*
 * What a person sees while the program started for a model switch has not yet answered it, through the whole
 * launcher with the production translator, whose `agy` answers which model it opens on only when the test lets it.
 * Messages and other switches wait for the answer; Desktop's other requests and answers go on to the new program
 * meanwhile. A Stop meanwhile is in `pipe-stop-held-switch.service.integration.test.ts`. Desktop closing its input,
 * a stop signal, a new program that ends before it answers, or a switch whose program before is itself a translator
 * each leave one honest outcome.
 */

const SECOND = 2;
const THIRD = 3;
const FOURTH = 4;
const SIGTERM_EXIT = 143;
const PAUSE_MS = 25;
const CONTEXT_ASK =
  '{"type":"control_request","request_id":"ctx-1","request":{"subtype":"get_context_usage"}}';
const FABLE_REFUSAL =
  '{"type":"control_response","response":{"subtype":"error","request_id":"r-fable","error":"Claude Fable is not available"}}';
/** Desktop's answer to a switch whose new program ended before it answered. */
const ENDED_UNANSWERED = "stopped before it took the switch, so the model was not changed";
const SET_MODEL_COMMAND: Readonly<Record<string, string>> = {
  id: "c-1",
  kind: "desktopSetModel",
  hostSession: "self",
  model: GEMINI,
};

/** Desktop makes the switch it was asked to: it answers the call and sends the switch as its own. */
async function desktopSwitches({ host, seen }: AnswerScene): Promise<void> {
  const call = (): string | undefined => seen().find((line) => line.includes("set_session_model"));
  await until(() => call() !== undefined, "Desktop was asked to switch");
  const { requestId, rpcId } = parseSentMcp(call() ?? "");
  const reply = {
    jsonrpc: "2.0",
    id: rpcId,
    result: { content: [{ type: "text", text: "This session already uses Gemini." }] },
  };
  host.send(`${mcpReplyLine(requestId, reply)}\n${TO_GEMINI}\n`);
}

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

test("EOF or a stop during switch leaves the held message unsent and answers the switch only once", async () => {
  for (const [ending, code] of [
    ["EOF", 0],
    ["SIGTERM", SIGTERM_EXIT],
  ] as const) {
    const gate = Promise.withResolvers<void>();
    await onClaudeSession(
      async (scene) => {
        const { host, seen } = scene;
        host.send(`${TO_ARGON}\n${NEXT}\n`);
        const translator = await opening(scene, "to-argon");
        if (ending === "EOF") {
          host.close();
          await until(() => resultsFor(seen(), "next-1").length > 0, "Desktop heard of the waiting message");
        } else {
          scene.signal(ending);
          await until(() => translator.process.signals.includes(ending), "the new program was told to stop");
        }
        gate.resolve();
        if (ending === "EOF") {
          await until(() => answersTo(seen(), "to-argon").length > 0, "Desktop heard the switch's answer");
          await translator.stop();
          translator.process.end({ code: 0, signal: undefined });
        }
        expect(await scene.running, ending).toBe(code);
        expect(host.started, ending).toHaveLength(SECOND);
        expect(answersTo(seen(), "to-argon"), ending).toHaveLength(1);
        expect(resultsFor(seen(), "next-1"), ending).toEqual([expect.stringContaining('"is_error":true')]);
        expect(inputOf(translator.process), ending).not.toContain(NEXT_WORDS);
        expect(translator.prompts, ending).toEqual([]);
      },
      { gate: gate.promise },
    );
  }
});

test("a daemon set-model while the switch waits for its answer waits too, then switches from where the answer left the session", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, daemon, seen, translators } = scene;
      host.send(`${TO_ARGON}\n`);
      const refusing = await opening(scene, "to-argon");
      daemon.offer({ ok: true, result: { control: SET_MODEL_COMMAND } });
      await desktopSwitches(scene);
      await Bun.sleep(PAUSE_MS);
      const hasSwitchWaited = !inputOf(refusing.process).includes('"to-gemini"');
      gate.resolve();
      await until(() => host.started.length === FOURTH, "the daemon's switch started its program");
      await until(
        () => daemon.requests("pipeInput").some((each) => each.args.controlResult !== undefined),
        "the daemon heard how its switch ended",
      );
      const report = daemon.requests("pipeInput").find((each) => each.args.controlResult !== undefined);
      await until(() => answersTo(seen(), "to-gemini").length > 0, "Desktop's switch was answered");
      expect(hasSwitchWaited).toBe(true);
      expect(answersTo(seen(), "to-argon")).toHaveLength(1);
      expect(modelOf(host.started[2])).not.toBe(GEMINI);
      expect(modelOf(host.started[3])).toBe(GEMINI);
      expect(report?.args.controlResult).toMatchObject({
        id: "c-1",
        ok: true,
        via: "desktop",
        note: "Model switch pending while the new program has yet to confirm the switch.",
      });
      expect(answersTo(seen(), "to-gemini")).toEqual(["success"]);
      await translators.at(-1)?.stop();
      host.started[3]?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { gate: gate.promise, hasSeatdLines: true },
  );
});

test("a failed switch back restores the last active translator, whether launched or selected", async () => {
  for (const [source, on, programs, error, initial] of [
    ["launched", GEMINI, THIRD, "error Claude Fable is not available", []],
    ["selected", FABLE, FOURTH, expect.stringContaining(ENDED_UNANSWERED), ["success"]],
  ] as const) {
    await onClaudeSession(
      async (scene) => {
        const { host, seen, translators } = scene;
        if (source === "selected") {
          host.send(`${TO_GEMINI}\n`);
          await until(() => answersTo(seen(), "to-gemini").length > 0, "the first switch was taken");
        }
        host.send(`${SET_FABLE}\n${NEXT}\n`);
        const nativeIndex = programs - 2;
        await until(
          () => inputOf(host.started[nativeIndex]).includes('"r-fable"'),
          "plain Claude read the switch",
        );
        const native = host.started[nativeIndex];
        if (source === "selected") {
          native?.end({ code: 1, signal: undefined });
        } else {
          native?.say(FABLE_REFUSAL);
        }
        await until(
          () => translators[1]?.prompts.length === 1,
          "the next message ran on the translator again",
        );
        expect(answersTo(seen(), "to-gemini"), source).toEqual([...initial]);
        expect(answersTo(seen(), "r-fable"), source).toEqual([error]);
        expect(host.started, source).toHaveLength(programs);
        const restored = host.started.at(-1);
        expect(restored?.argv, source).toContain("--agy");
        expect(modelOf(restored), source).toBe(GEMINI);
        expect(translators[1]?.prompts[0], source).toContain(NEXT_WORDS);
        expect(inputOf(native), source).not.toContain(NEXT_WORDS);
        await until(() => resultsFor(seen(), "next-1").length > 0, "Desktop read the translator's answer");
        expect(resultsFor(seen(), "next-1"), source).toHaveLength(1);
        await translators[1]?.stop();
        restored?.end({ code: 0, signal: undefined });
        expect(await scene.running, source).toBe(0);
      },
      { on },
    );
  }
});
