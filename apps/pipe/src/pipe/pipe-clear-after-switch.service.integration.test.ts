import { expect, test } from "bun:test";
import {
  answerDrain,
  BRIEF,
  GEMINI,
  inputOf,
  launchArgsOn,
  onSession,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";
import {
  askToSwitch,
  echoOf,
  LATER,
  MESSAGE,
  oldProgramAnswers,
  queueMessage,
  resultFor,
} from "./_pipe-switch-queued-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

test("a clear behind a queued switch to native Claude goes to the replacement, not the retiring translator", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      const { first, host } = scene;
      await queueMessage(scene);
      await askToSwitch(scene);
      const clear = typed("/clear");
      const later = typed("after the clear", "", LATER);
      host.send(`${clear}\n${later}\n`);
      await oldProgramAnswers(scene, "after-clear-and-later");
      expect(inputOf(first).split("seatd_drain_before_replace")).toHaveLength(2);
      expect(inputOf(first)).not.toContain(clear);
      expect(inputOf(first)).not.toContain(later);

      first?.say(resultFor("brief-1"));
      first?.say(echoOf(MESSAGE));
      first?.say(resultFor(MESSAGE));
      await answerDrain(first);
      await until(() => host.started.length === 2, "the replacement started");
      await acceptSwitch(host.started[1], "r-fable");
      await until(() => inputOf(host.started[1]).includes(later), "the replacement received all held input");
      const [, native] = host.started;
      expect(
        inputOf(native)
          .split("\n")
          .filter((line) => [SET_FABLE, clear, later].includes(line)),
      ).toEqual([SET_FABLE, clear, later]);
      native?.end({ code: 0, signal: undefined });
      expect(await scene.running).toBe(0);
      expect(host.started).toHaveLength(2);
    },
    { firstLines: [BRIEF] },
  );
});
