import { expect, test } from "bun:test";
import { GEMINI, inputOf, SET_FABLE } from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";
import {
  type AnswerScene,
  answersTo,
  NEXT,
  NEXT_WORDS,
  onClaudeSession,
  resultsFor,
} from "./_pipe-switch-answer-scene.ts";

/*
 * Stop pressed right after a model switch, while the translator the session went back to is still opening its `agy`
 * (#119), through the whole launcher with the production translator: the message sent before the Stop is never given
 * to `agy` and has one result saying it was stopped, as a stopped turn says it (stop reason `cancelled`).
 */

const THIRD = 3;
const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';
const FABLE_REFUSAL =
  '{"type":"control_response","response":{"subtype":"error","request_id":"r-fable","error":"Claude Fable is not available"}}';

/**
 * From a session on a translator, the person switches to plain Claude and sends a message; plain Claude refuses the
 * switch, so the session goes back to a new translator, which reads the message while its `agy` opens; then the Stop.
 */
async function stopWhileTheTranslatorReopens(scene: AnswerScene): Promise<void> {
  const { host, seen, translators } = scene;
  host.send(`${SET_FABLE}\n${NEXT}\n`);
  await until(() => inputOf(host.started[1]).includes('"r-fable"'), "plain Claude read the switch");
  host.started[1]?.say(FABLE_REFUSAL);
  await until(
    () => inputOf(translators[1]?.process).includes(NEXT_WORDS),
    "the message reached the translator",
  );
  host.send(`${STOP}\n`);
  await until(() => answersTo(seen(), "stop-1").length > 0, "the Stop answered while agy opens");
}

test("a message sent as a refused switch goes back to the translator, stopped before its agy opened, is never given to agy", async () => {
  const reopening = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, seen, translators } = scene;
      try {
        await stopWhileTheTranslatorReopens(scene);
      } finally {
        reopening.resolve();
      }
      await until(() => resultsFor(seen(), "next-1").length > 0, "the stopped message's result");
      expect(host.started).toHaveLength(THIRD);
      expect(answersTo(seen(), "stop-1")).toEqual(["success"]);
      expect(translators[1]?.prompts).toEqual([]);
      const [result] = resultsFor(seen(), "next-1");
      expect(resultsFor(seen(), "next-1")).toHaveLength(1);
      expect(result).toContain('"stop_reason":"cancelled"');
      expect(result).toContain('"is_error":false');
      await translators[1]?.stop();
      host.started[2]?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
    },
    { on: GEMINI, opens: [undefined, reopening.promise] },
  );
});
