import { expect, test } from "bun:test";
import {
  answerDrain,
  BRIEF,
  GEMINI,
  inputOf,
  launchArgsOn,
  onSession,
  PERMISSION_ANSWER,
  PERMISSION_ASK,
  typed,
} from "./_pipe-clear-scene.ts";
import { PROGRAM_EXIT, until } from "./_pipe-scene.ts";
import {
  askToSwitch,
  echoOf,
  failNewPrograms,
  LATER,
  MESSAGE,
  oldProgramAnswers,
  queueMessage,
  resultFor,
  type Scene,
  SET_GEMINI,
} from "./_pipe-switch-queued-scene.ts";

const ORIGINAL_REPLACEMENT_AND_ROLLBACK = 3;
const WITHDRAW = `{"type":"control_request","request_id":"withdraw","request":{"subtype":"cancel_async_message","message_uuid":"${MESSAGE}"}}`;
const WITHDRAWN = `{"type":"control_response","response":{"subtype":"success","request_id":"withdraw","response":{"cancelled":true,"message_uuid":"${MESSAGE}"}}}`;
const ASK = PERMISSION_ASK.replace("ask-1", "ask-at-exit");
const ANSWER = PERMISSION_ANSWER.replace("ask-1", "ask-at-exit");

async function openControls(scene: Scene): Promise<void> {
  await queueMessage(scene);
  await askToSwitch(scene);
  scene.host.send(`${WITHDRAW}\n`);
  await until(() => inputOf(scene.first).includes(WITHDRAW), "the outgoing program received the withdrawal");
  scene.first?.say(ASK);
  await until(() => scene.seen().includes(ASK), "Desktop received the outgoing program's permission request");
}

function linesFor(scene: Scene, id: string): readonly string[] {
  return scene.seen().filter((line) => line.includes(`"request_id":"${id}"`));
}

/** The launcher's exit includes its stdout drain. The empty chunk before caller EOF also joins the relay writer,
 * including a deferred swap incorrectly started by that drain. Neither observation depends on a timed quiet period. */
async function finishAfterChildExit(scene: Scene): Promise<number> {
  const { first, host, running } = scene;
  first?.end({ code: PROGRAM_EXIT, signal: undefined });
  const code = await running;
  await closeCaller(host);
  return code;
}

async function closeCaller(host: Scene["host"]): Promise<void> {
  host.send("");
  host.close();
  await until(() => !host.isReadingCaller(), "the launcher finished reading from Desktop");
}

test("exit during a deferred switch errors the unanswered withdrawal and closes the unanswered prompt", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      await openControls(scene);
      expect(await finishAfterChildExit(scene)).toBe(PROGRAM_EXIT);
      const withdrawal = linesFor(scene, "withdraw").map((line): unknown => JSON.parse(line));
      expect({ withdrawal, prompt: linesFor(scene, "ask-at-exit") }).toEqual({
        withdrawal: [
          {
            type: "control_response",
            response: expect.objectContaining({ subtype: "error", error: expect.stringContaining("exited") }),
          },
        ],
        prompt: [ASK, '{"type":"control_cancel_request","request_id":"ask-at-exit"}'],
      });
      expect(scene.host.started).toHaveLength(1);
    },
    { firstLines: [BRIEF] },
  );
});

test("exit drains the real withdrawal reply and leaves a permission answer already delivered alone", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      await openControls(scene);
      scene.host.send(`${ANSWER}\n`);
      await until(() => inputOf(scene.first).includes(ANSWER), "the program received the permission answer");
      scene.first?.say(WITHDRAWN);
      expect(linesFor(scene, "withdraw")).toBeEmpty();
      expect(await finishAfterChildExit(scene)).toBe(PROGRAM_EXIT);
      expect(linesFor(scene, "withdraw")).toEqual([WITHDRAWN]);
      expect(linesFor(scene, "ask-at-exit")).toEqual([ASK]);
      expect(scene.seen().filter((line) => line.includes('"type":"result"'))).toEqual([
        expect.stringContaining('"user_message_uuid":"brief-1"'),
      ]);
      expect(scene.host.started).toHaveLength(1);
    },
    { firstLines: [BRIEF] },
  );
});

for (const atExit of ["brief running", "M queued", "M running"]) {
  test(`when the old translator exits with ${atExit}, Desktop gets the unfinished results and one failed switch, with no new child`, async () => {
    await onSession(
      launchArgsOn(GEMINI),
      async (scene) => {
        await queueMessage(scene);
        await askToSwitch(scene);
        if (atExit !== "brief running") {
          scene.first?.say(resultFor("brief-1"));
        }
        if (atExit === "M running") {
          scene.first?.say(echoOf(MESSAGE));
        }
        expect(scene.host.isReadingCaller()).toBe(true);
        expect(await finishAfterChildExit(scene)).toBe(PROGRAM_EXIT);
        const results = scene.seen().filter((line) => line.includes('"type":"result"'));
        const answers = scene.seen().filter((line) => line.includes('"request_id":"r-fable"'));
        expect(scene.host.started).toHaveLength(1);
        expect(results).toHaveLength(2);
        let brief = resultFor("brief-1");
        if (atExit === "brief running") {
          brief = '"is_error":true';
        }
        expect(results[0]).toContain(brief);
        expect(results[0]).toContain('"user_message_uuid":"brief-1"');
        expect(results[1]).toContain('"user_message_uuid":"queued-M"');
        expect(results[1]).toContain('"is_error":true');
        expect(answers).toHaveLength(1);
        expect(answers[0]).toContain('"subtype":"error"');
        expect(answers[0]).toContain("The session ended before the model was changed.");
      },
      { firstLines: [BRIEF] },
    );
  });
}

test("failed replacement and rollback also settle each later held message and selection without sending them", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async (scene) => {
      await queueMessage(scene);
      await askToSwitch(scene);
      const later = typed("later task", "", LATER);
      scene.host.send(`${later}\n${SET_GEMINI}\n`);
      await oldProgramAnswers(scene, "after-both-held");
      scene.first?.say(resultFor("brief-1"));
      scene.first?.say(echoOf(MESSAGE));
      scene.first?.say(resultFor(MESSAGE));
      await answerDrain(scene.first);
      expect(await scene.running).not.toBe(0);
      await closeCaller(scene.host);
      const told = scene.seen();
      const results = told.filter((line) => line.includes('"type":"result"'));
      expect(results).toEqual([resultFor("brief-1"), resultFor(MESSAGE), expect.stringContaining(LATER)]);
      expect(results[2]).toContain('"is_error":true');
      expect(results[2]).toContain("not sent");
      expect(told.filter((line) => line.includes('"request_id":"r-fable"'))).toEqual([
        expect.stringContaining('"subtype":"error"'),
      ]);
      expect(told.filter((line) => line.includes('"request_id":"r-gemini"'))).toEqual([
        expect.stringContaining('"subtype":"error"'),
      ]);
      expect(told.filter((line) => line.includes(LATER))).toHaveLength(1);
      expect(scene.host.started).toHaveLength(ORIGINAL_REPLACEMENT_AND_ROLLBACK);
      for (const child of scene.host.started) {
        expect(inputOf(child)).not.toContain(later);
        expect(inputOf(child)).not.toContain(SET_GEMINI);
      }
    },
    { firstLines: [BRIEF], onStart: failNewPrograms },
  );
});
