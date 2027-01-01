import { expect, test } from "bun:test";
import { inputOf, typed } from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";
import {
  type AnswerScene,
  answersTo,
  echoOf,
  NEXT,
  NEXT_WORDS,
  onClaudeSession,
  resultFor,
  resultsFor,
  TO_ARGON,
  TO_GEMINI,
} from "./_pipe-switch-answer-scene.ts";
import type { RunningTranslator } from "./_pipe-switch-bridge.ts";

/*
 * Stop pressed while the launcher holds a message for a model switch's answer (#119), through the whole launcher with
 * the production translator, whose `agy` answers which model it opens on only when the test lets it. With no turn
 * running, each message the person sent before the Stop gets one result saying it was stopped (stop reason
 * `cancelled`), in the order sent, and no program is given it, whether the switch is then taken or refused. The Stop
 * still goes on to the new program. A message sent after the Stop, a turn running when it comes, and a message the
 * person did not type each leave the held messages to run. The switch's wait for the program before it, and the turn
 * and clear cases around it, are in `pipe-stop-held-switch-guards.service.integration.test.ts`.
 */

const THIRD = 3;
const STOP = '{"type":"control_request","request_id":"stop-1","request":{"subtype":"interrupt"}}';
const STOP_TAKEN = '{"type":"control_response","response":{"subtype":"success","request_id":"stop-1"}}';
const STOPPED = '"stop_reason":"cancelled"';
/** The message a result is for. */
const OWNER = /"user_message_uuid":"(?<id>[^"]+)"/u;
const NEXT_TWO_WORDS = "And then this.";
const NEXT_TWO = typed(NEXT_TWO_WORDS, "", "next-2");
const LATER_WORDS = "Do this instead.";
/** Sent with Send Now, after the Stop. */
const LATER = typed(LATER_WORDS, '"priority":"now",', "later-1");
const FIRST = typed("Run the brief.", "", "first-1");
const QUEUED = typed("Then the tests.", "", "queued-1");
const PEER_WORDS = "A peer asks this.";
const PEER = `{"type":"user","uuid":"peer-1","session_id":"","parent_tool_use_id":null,"origin":{"kind":"peer"},"message":{"role":"user","content":"${PEER_WORDS}"}}`;
const INBOX_WORDS = "From the inbox.";
const INBOX = `{"type":"user","uuid":"inbox-1","session_id":"","parent_tool_use_id":null,"seatdInbox":true,"message":{"role":"user","content":"${INBOX_WORDS}"}}`;

/** The first translator has read the switch `requestId`, and has not answered it. */
async function opening(scene: AnswerScene, requestId: string): Promise<RunningTranslator> {
  await until(
    () => inputOf(scene.translators[0]?.process).includes(`"${requestId}"`),
    "the new program read the switch",
  );
  const [translator] = scene.translators;
  if (translator === undefined) {
    throw new Error("no translator read the switch");
  }
  return translator;
}

/** Desktop's Stop, once the new program has read it. */
async function stop(scene: AnswerScene, translator: RunningTranslator): Promise<void> {
  scene.host.send(`${STOP}\n`);
  await until(() => inputOf(translator.process).includes('"stop-1"'), "Stop went on to the new program");
}

/** What the new program, a translator, was given to run, every prompt joined. */
function promptsOf(scene: AnswerScene): string {
  return scene.translators[0]?.prompts.join("\n") ?? "";
}

/** Ends the session's last program, and with it the session: what the launcher exits with. */
async function endSession(scene: AnswerScene): Promise<number> {
  await scene.translators.at(-1)?.stop();
  scene.host.started.at(-1)?.end({ code: 0, signal: undefined });
  return await scene.running;
}

/** A switch the new program takes leaves the session on it; one it refuses, on plain Claude started again. */
const SWITCHES = [
  { takes: "takes", line: TO_GEMINI, id: "to-gemini" },
  { takes: "refuses", line: TO_ARGON, id: "to-argon" },
] as const;

for (const asked of SWITCHES) {
  test(`Stop before a new program that ${asked.takes} the switch answers it stops the message held for the answer, which no program is given`, async () => {
    const gate = Promise.withResolvers<void>();
    await onClaudeSession(
      async (scene) => {
        const { host, seen } = scene;
        host.send(`${asked.line}\n${NEXT}\n`);
        await stop(scene, await opening(scene, asked.id));
        gate.resolve();
        await until(() => answersTo(seen(), asked.id).length > 0, "Desktop heard the switch's answer");
        // A message sent once the switch is answered runs where the answer left the session, and nothing before it.
        host.send(`${typed(LATER_WORDS, "", "later-1")}\n`);
        let ranOn = promptsOf(scene);
        if (asked.takes === "refuses") {
          await until(() => host.started.length === THIRD, "plain Claude started again");
          const [, , restarted] = host.started;
          await until(
            () => inputOf(restarted).includes(LATER_WORDS),
            "the later message reached plain Claude",
          );
          restarted?.say(echoOf("later-1"));
          restarted?.say(resultFor("later-1"));
          ranOn = inputOf(restarted);
        } else {
          await until(() => promptsOf(scene).includes(LATER_WORDS), "the later message ran on the new model");
          ranOn = promptsOf(scene);
        }
        await until(
          () => resultsFor(seen(), "later-1").length > 0,
          "Desktop read the later message's result",
        );
        expect(ranOn).not.toContain(NEXT_WORDS);
        expect(promptsOf(scene)).not.toContain(NEXT_WORDS);
        expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining(STOPPED)]);
        expect(resultsFor(seen(), "next-1")[0]).toContain('"is_error":true');
        expect(answersTo(seen(), "stop-1")).toEqual(["success"]);
        expect(answersTo(seen(), asked.id)).toHaveLength(1);
        expect(resultsFor(seen(), "later-1")).toHaveLength(1);
        expect(await endSession(scene)).toBe(0);
      },
      { gate: gate.promise },
    );
  });
}

test("two messages held for the answer are both stopped, each with one result, in the order sent", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, seen } = scene;
      host.send(`${TO_GEMINI}\n${NEXT}\n${NEXT_TWO}\n`);
      await stop(scene, await opening(scene, "to-gemini"));
      gate.resolve();
      await until(() => answersTo(seen(), "to-gemini").length > 0, "Desktop heard the switch's answer");
      host.send(`${typed(LATER_WORDS, "", "later-1")}\n`);
      await until(() => resultsFor(seen(), "later-1").length > 0, "the later message ran on the new model");
      const results = resultsFor(seen());
      expect(results.map((line) => OWNER.exec(line)?.groups?.id)).toEqual(["next-1", "next-2", "later-1"]);
      expect(results.slice(0, 2)).toEqual([
        expect.stringContaining(STOPPED),
        expect.stringContaining(STOPPED),
      ]);
      expect(promptsOf(scene)).not.toContain(NEXT_WORDS);
      expect(promptsOf(scene)).not.toContain(NEXT_TWO_WORDS);
      expect(await endSession(scene)).toBe(0);
    },
    { gate: gate.promise },
  );
});

test("a message sent with Send Now after the Stop waits for the answer and runs; the one before the Stop does not", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, seen } = scene;
      host.send(`${TO_GEMINI}\n${NEXT}\n`);
      const translator = await opening(scene, "to-gemini");
      await stop(scene, translator);
      host.send(`${LATER}\n`);
      await until(() => answersTo(seen(), "stop-1").length > 0, "the Stop was answered");
      const hasLaterWaited = !inputOf(translator.process).includes(LATER_WORDS);
      gate.resolve();
      await until(() => resultsFor(seen(), "later-1").length > 0, "the message sent after the Stop ran");
      expect(hasLaterWaited).toBe(true);
      expect(translator.prompts).toEqual([expect.stringContaining(LATER_WORDS)]);
      expect(resultsFor(seen(), "later-1")).toEqual([expect.not.stringContaining(STOPPED)]);
      expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining(STOPPED)]);
      expect(await endSession(scene)).toBe(0);
    },
    { gate: gate.promise },
  );
});

test("a Stop while the switch waits for running turns is the running turn's: the message held behind the switch runs once the switch is taken", async () => {
  await onClaudeSession(async (scene) => {
    const { host, native, seen } = scene;
    host.send(`${FIRST}\n`);
    await until(() => inputOf(native).includes("first-1"), "plain Claude read the first message");
    native?.say(echoOf("first-1"));
    host.send(`${QUEUED}\n`);
    await until(() => inputOf(native).includes("queued-1"), "plain Claude queued the second message");
    // The switch waits for the running turn and the one queued behind it; the next message waits behind the switch.
    host.send(`${TO_GEMINI}\n${NEXT}\n${STOP}\n`);
    await until(() => inputOf(native).includes('"stop-1"'), "the Stop reached the running turn");
    native?.say(STOP_TAKEN);
    native?.say(resultFor("first-1"));
    native?.say(echoOf("queued-1"));
    native?.say(resultFor("queued-1"));
    await until(() => resultsFor(seen(), "next-1").length > 0, "the held message ran on the new model");
    expect(inputOf(native)).not.toContain(NEXT_WORDS);
    expect(promptsOf(scene)).toContain(NEXT_WORDS);
    expect(resultsFor(seen(), "next-1")).toEqual([expect.not.stringContaining(STOPPED)]);
    expect(answersTo(seen(), "stop-1")).toEqual(["success"]);
    expect(await endSession(scene)).toBe(0);
  });
});

test("a held message the person did not type, a peer's or an inbox delivery, is not stopped and runs", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, seen } = scene;
      host.send(`${TO_GEMINI}\n${PEER}\n${NEXT}\n${INBOX}\n`);
      await stop(scene, await opening(scene, "to-gemini"));
      gate.resolve();
      await until(
        () => promptsOf(scene).includes(PEER_WORDS) && promptsOf(scene).includes(INBOX_WORDS),
        "the peer's message and the inbox delivery ran on the new model",
      );
      expect(promptsOf(scene)).not.toContain(NEXT_WORDS);
      expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining(STOPPED)]);
      expect(resultsFor(seen(), "peer-1").join()).not.toContain(STOPPED);
      expect(resultsFor(seen(), "inbox-1").join()).not.toContain(STOPPED);
      expect(await endSession(scene)).toBe(0);
    },
    { gate: gate.promise },
  );
});
