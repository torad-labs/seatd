import { expect, test } from "bun:test";
import { FABLE, GEMINI, inputOf, typed } from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { until } from "./_pipe-scene.ts";
import {
  type AnswerScene,
  ARGON_UPSTREAM,
  answersTo,
  FORKED_ID,
  modelOf,
  NEXT,
  NEXT_WORDS,
  onClaudeSession,
  TO_ARGON,
  TO_GEMINI,
} from "./_pipe-switch-answer-scene.ts";

/*
 * What a person sees when they switch a Desktop session's model and the program started for the new model answers
 * the switch (32-pipe-seats.md section 2.1), through the whole launcher with the production translator. A switch it
 * accepts stands: Desktop is told so and the next message runs on the new model. A switch it refuses leaves the
 * session on the program it replaced, as a replacement that cannot start does: Desktop is told why, the program that
 * runs is the one Desktop says, and the next message, even one sent before the answer came, reaches that program in
 * its own conversation. When that program cannot be started again either, the session ends and says so; it never
 * goes on with the program Desktop was told it is not using.
 */

const SECOND = 2;
const THIRD = 3;
const FOURTH = 4;
const SIGTERM_EXIT = 143;
const BRIEF = typed("Run the brief", "", "brief-1");
/** The translator's answer when `agy` refuses the model it was opened with. */
/** How the launcher ends the turn a switch stopped, as the turn's one result. */
const TURN_STOPPED = "while this turn was running";
const REFUSED = new RegExp(`^error .*refused .*${ARGON_UPSTREAM}`, "u");

/** Where a switch left the session once it was answered: what Desktop was told, and the program that runs. */
interface WhereLeft {
  readonly answers: readonly string[];
  readonly isReplacementStopped: boolean;
  readonly model: string | undefined;
  readonly isTranslator: boolean;
  readonly isOwnConversation: boolean;
  readonly restarted: FakeProcess;
}

/** What became of the next message: Desktop's results for it, and whether the refusing translator got it. */
interface NextSeen {
  readonly results: readonly string[];
  readonly hasReachedTranslator: boolean;
  readonly prompts: number;
}

function echoOf(uuid: string): string {
  return `{"type":"user","uuid":"${uuid}","isReplay":true,"session_id":"${FORKED_ID}","message":{"role":"user","content":"${uuid}"}}`;
}

function resultFor(uuid: string): string {
  return `{"type":"result","subtype":"success","is_error":false,"session_id":"${FORKED_ID}","user_message_uuid":"${uuid}","result":"done"}`;
}

/** Desktop's results, as Desktop reads them: every one, or only those for the message `uuid`. */
function resultsFor(seen: readonly string[], uuid?: string): readonly string[] {
  return seen.filter(
    (line) =>
      line.startsWith('{"type":"result"') &&
      (uuid === undefined || line.includes(`"user_message_uuid":"${uuid}"`)),
  );
}

/** Once the switch to argon is answered and a third program started: what Desktop was told, and what runs. */
async function afterRefusal(scene: AnswerScene): Promise<WhereLeft> {
  const { host, seen } = scene;
  await until(() => answersTo(seen(), "to-argon").length > 0, "Desktop heard the switch's answer");
  await until(() => host.started.length === THIRD, "the program the switch replaced started again");
  const [, translator, restarted] = host.started;
  if (restarted === undefined) {
    throw new Error("no third program");
  }
  return {
    answers: answersTo(seen(), "to-argon"),
    isReplacementStopped: translator?.signals.includes("SIGTERM") === true,
    model: modelOf(restarted),
    isTranslator: restarted.argv.includes("--acp"),
    isOwnConversation: restarted.argv.includes(`--resume=${FORKED_ID}`),
    restarted,
  };
}

/** `restarted` answers the next message once it has it: what Desktop read for it, and what the translator got. */
async function nextAnsweredBy(scene: AnswerScene, restarted: FakeProcess): Promise<NextSeen> {
  await until(() => inputOf(restarted).includes(NEXT_WORDS), "the next message reached the program before");
  restarted.say(echoOf("next-1"));
  restarted.say(resultFor("next-1"));
  await until(() => resultsFor(scene.seen(), "next-1").length > 0, "Desktop read the answer");
  return {
    results: resultsFor(scene.seen(), "next-1"),
    hasReachedTranslator: inputOf(scene.translators[0]?.process).includes(NEXT_WORDS),
    prompts: scene.translators[0]?.prompts.length ?? 0,
  };
}

/** The last program ends as a program that finished does, and with it the session: its exit code. */
function endWith(scene: AnswerScene, last: FakeProcess | undefined): Promise<number> {
  last?.end({ code: 0, signal: undefined });
  return scene.running;
}

/** Where a refused switch leaves the session: Desktop told why, the translator stopped, plain Claude Fable resumed. */
const BACK_ON_FABLE: Readonly<Record<keyof Omit<WhereLeft, "restarted">, unknown>> = {
  answers: [expect.stringMatching(REFUSED)],
  isReplacementStopped: true,
  model: FABLE,
  isTranslator: false,
  isOwnConversation: true,
};

/** The next message went to plain Claude alone, and Desktop read plain Claude's answer to it. */
const ANSWERED_BY_CLAUDE: NextSeen = {
  results: [resultFor("next-1")],
  hasReachedTranslator: false,
  prompts: 0,
};

test("a switch the replacement accepts stands: Desktop is told so and the next message runs on the new model", async () => {
  await onClaudeSession(async (scene) => {
    const { host, native, translators, seen } = scene;
    host.send(`${TO_GEMINI}\n`);
    await until(() => answersTo(seen(), "to-gemini").length > 0, "Desktop heard the switch's answer");
    expect(answersTo(seen(), "to-gemini")).toEqual(["success"]);
    host.send(`${NEXT}\n`);
    await until(() => translators[0]?.prompts.length === 1, "the next message ran");
    expect(translators[0]?.prompts[0]).toContain(NEXT_WORDS);
    await until(() => resultsFor(seen(), "next-1").length > 0, "Desktop read the answer");
    expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining('"is_error":false')]);
    expect(inputOf(native)).not.toContain(NEXT_WORDS);
    expect(host.started).toHaveLength(SECOND);
    expect(modelOf(host.started[1])).toBe(GEMINI);
    await translators[0]?.stop();
    expect(await endWith(scene, host.started[1])).toBe(0);
  });
});

test("a switch the replacement refuses goes back to the program it replaced, and a message sent before the answer reaches that program", async () => {
  await onClaudeSession(async (scene) => {
    scene.host.send(`${TO_ARGON}\n${NEXT}\n`);
    const back = await afterRefusal(scene);
    expect(back).toMatchObject(BACK_ON_FABLE);
    expect(await nextAnsweredBy(scene, back.restarted)).toEqual(ANSWERED_BY_CLAUDE);
    expect(scene.host.started).toHaveLength(THIRD);
    expect(await endWith(scene, back.restarted)).toBe(0);
  });
});

test("a switch refused while a turn runs ends that turn once, and the program before answers what comes next", async () => {
  await onClaudeSession(
    async (scene) => {
      const { host, native, seen } = scene;
      await until(() => inputOf(native).includes("Run the brief"), "the brief reached plain Claude");
      native?.say(echoOf("brief-1"));
      await until(() => seen().includes(echoOf("brief-1")), "the turn is running");
      host.send(`${TO_ARGON}\n`);
      const back = await afterRefusal(scene);
      expect(back).toMatchObject(BACK_ON_FABLE);
      expect(resultsFor(seen())).toEqual([expect.stringContaining(TURN_STOPPED)]);
      host.send(`${NEXT}\n`);
      expect(await nextAnsweredBy(scene, back.restarted)).toEqual(ANSWERED_BY_CLAUDE);
      expect(resultsFor(seen())).toEqual([
        expect.stringContaining(TURN_STOPPED),
        ...ANSWERED_BY_CLAUDE.results,
      ]);
      expect(await endWith(scene, back.restarted)).toBe(0);
    },
    { firstLines: [BRIEF] },
  );
});

test("after a refused switch, a switch the replacement accepts still takes the session to the new model", async () => {
  await onClaudeSession(async (scene) => {
    const { host, translators, seen } = scene;
    host.send(`${TO_ARGON}\n`);
    expect(await afterRefusal(scene)).toMatchObject(BACK_ON_FABLE);
    host.send(`${TO_GEMINI}\n${NEXT}\n`);
    await until(() => answersTo(seen(), "to-gemini").length > 0, "Desktop heard the second switch's answer");
    expect(answersTo(seen(), "to-gemini")).toEqual(["success"]);
    await until(() => translators[1]?.prompts.length === 1, "the next message ran on the new model");
    expect(translators[1]?.prompts[0]).toContain(NEXT_WORDS);
    expect(host.started).toHaveLength(FOURTH);
    expect(modelOf(host.started[3])).toBe(GEMINI);
    await translators[1]?.stop();
    expect(await endWith(scene, host.started[3])).toBe(0);
  });
});

test("a refused switch whose replaced program cannot start again ends the session, and the waiting message is said unsent", async () => {
  await onClaudeSession(
    async (scene) => {
      const { host, seen, running } = scene;
      host.send(`${TO_ARGON}\n${NEXT}\n`);
      expect(await running).toBe(SIGTERM_EXIT);
      expect(host.started).toHaveLength(THIRD);
      expect(answersTo(seen(), "to-argon")).toEqual([expect.stringMatching(REFUSED)]);
      expect(host.started.some((started) => inputOf(started).includes(NEXT_WORDS))).toBe(false);
      expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining('"is_error":true')]);
      expect(resultsFor(seen(), "next-1")[0]).toContain("was not sent to a program");
    },
    { fates: ["runs", "runs", "endsAtOnce"] },
  );
});
