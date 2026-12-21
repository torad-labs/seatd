import { expect, test } from "bun:test";
import { FABLE, GEMINI, inputOf, resumingArgsOf, SET_FABLE, typed } from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { until } from "./_pipe-scene.ts";
import {
  type AnswerScene,
  ARGON_UPSTREAM,
  answersTo,
  echoOf,
  FORKED_ID,
  modelOf,
  NEXT,
  NEXT_WORDS,
  onClaudeSession,
  resultFor,
  resultsFor,
  TO_ARGON,
  TO_GEMINI,
} from "./_pipe-switch-answer-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

/*
 * What a person sees when they switch a Desktop session's model and the program started for the new model answers
 * the switch (32-pipe-seats.md section 2.1), through the whole launcher with the production translator. A switch it
 * accepts stands: Desktop is told so and the next message runs on the new model. A switch it refuses, or whose program
 * ends before it answers, leaves the session on the program it replaced, as a replacement that cannot start does:
 * Desktop is told why, the program that runs is the one Desktop says, and the next message, even one sent before the
 * answer came, reaches that program in its own conversation. When that program cannot be started again either, the
 * session ends and says so; it never goes on with the program Desktop was told it is not using.
 */

const SECOND = 2;
const THIRD = 3;
const FOURTH = 4;
const BRIEF = typed("Run the brief", "", "brief-1");
/** How the launcher ends the turn a switch stopped, as the turn's one result. */
const TURN_STOPPED = "This turn was stopped to switch models.";
/** The translator's answer when `agy` refuses the model it was opened with: it says so and names the model. */
const REFUSED = new RegExp(`^error .*refused .*${ARGON_UPSTREAM}`, "u");
/** How the launcher ends when neither the switch's program nor the one before it can go on, and what it says. */
const NEITHER_EXIT = 1;
const NEITHER = "The session ended because neither the program for";
/** Desktop's answer to a switch whose program ended before it answered. */
const ENDED_UNANSWERED = `error The program for ${GEMINI} stopped before it took the switch, so the model was not changed.`;
const CONTEXT_ASK =
  '{"type":"control_request","request_id":"ctx-1","request":{"subtype":"get_context_usage"}}';
/** Pauses `until` waits while the launcher reads the dead program's output before going back (the drain grace). */
const ANSWER_WAIT_TRIES = 3000;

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

/** Once the switch `requestId` is answered and a third program started: what Desktop was told, and what runs. */
async function afterRefusal(scene: AnswerScene, requestId = "to-argon"): Promise<WhereLeft> {
  const { host, seen } = scene;
  await until(() => answersTo(seen(), requestId).length > 0, "Desktop heard the switch's answer");
  await until(() => host.started.length === THIRD, "the program the switch replaced started again");
  const [, translator, restarted] = host.started;
  if (restarted === undefined) {
    throw new Error("no third program");
  }
  return {
    answers: answersTo(seen(), requestId),
    isReplacementStopped: translator?.signals.includes("SIGTERM") === true,
    model: modelOf(restarted),
    isTranslator: restarted.argv.includes("--acp"),
    isOwnConversation: resumingArgsOf(restarted).join(" ") === `--resume=${FORKED_ID}`,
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

test("returning from agy to Claude Code resumes the live fork without forking it again", async () => {
  await onClaudeSession(async (scene) => {
    const { host, seen, native } = scene;
    expect(native?.argv).toContain("--fork-session");
    host.send(`${TO_GEMINI}\n${NEXT}\n`);
    await until(() => resultsFor(seen(), "next-1").length > 0, "agy answered in the fork");
    const later = typed("after the switch", "", "next-2");
    host.send(`${SET_FABLE}\n${later}\n`);
    await until(() => host.started.length === THIRD, "Claude Code restarted");
    const [, translator, returned] = host.started;
    await acceptSwitch(returned, "r-fable");
    await until(() => inputOf(returned).includes(later), "the held message reached Claude Code");
    expect(resumingArgsOf(translator)).toEqual([`--resume=${FORKED_ID}`]);
    expect(resumingArgsOf(returned)).toEqual([`--resume=${FORKED_ID}`]);
    expect(inputOf(returned)).not.toContain(NEXT_WORDS);
    expect(inputOf(returned).split(later)).toHaveLength(2);
    expect(await endWith(scene, returned)).toBe(0);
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

test("a refused switch whose replaced program cannot start again ends the session, says so once, and the waiting message is said unsent", async () => {
  await onClaudeSession(
    async (scene) => {
      const { host, seen, running } = scene;
      host.send(`${TO_ARGON}\n${NEXT}\n`);
      expect(await running).toBe(NEITHER_EXIT);
      expect(host.started).toHaveLength(THIRD);
      expect(answersTo(seen(), "to-argon")).toEqual([expect.stringMatching(REFUSED)]);
      expect(resultsFor(seen()).filter((line) => line.includes(NEITHER))).toHaveLength(1);
      expect(host.started.some((started) => inputOf(started).includes(NEXT_WORDS))).toBe(false);
      expect(resultsFor(seen(), "next-1")).toEqual([expect.stringContaining('"is_error":true')]);
      expect(resultsFor(seen(), "next-1")[0]).toContain("was not sent to a program");
    },
    { fates: ["runs", "runs", "endsAtOnce"] },
  );
});

test("a switch whose new program ends before it answers goes back to the program it replaced, Desktop told once it failed", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, translators } = scene;
      host.send(`${TO_GEMINI}\n${NEXT}\n`);
      await until(
        () => inputOf(translators[0]?.process).includes('"to-gemini"'),
        "the new program read the switch",
      );
      // The translator stops reading and writing before `agy` may answer, so it never answers the switch.
      const stopping = translators[0]?.stop();
      gate.resolve();
      await stopping;
      translators[0]?.process.end({ code: 1, signal: undefined });
      const back = await afterRefusal(scene, "to-gemini");
      expect(back).toMatchObject({ ...BACK_ON_FABLE, answers: [ENDED_UNANSWERED] });
      expect(await nextAnsweredBy(scene, back.restarted)).toEqual(ANSWERED_BY_CLAUDE);
      expect(host.started).toHaveLength(THIRD);
      expect(await endWith(scene, back.restarted)).toBe(0);
    },
    { gate: gate.promise },
  );
});

test("a Desktop line written to a new program whose input closed goes back as when it ends, Desktop told once it failed", async () => {
  const gate = Promise.withResolvers<void>();
  await onClaudeSession(
    async (scene) => {
      const { host, translators, seen } = scene;
      host.send(`${TO_GEMINI}\n${NEXT}\n`);
      await until(
        () => inputOf(translators[0]?.process).includes('"to-gemini"'),
        "the new program read the switch",
      );
      const [translator] = translators;
      if (translator === undefined) {
        throw new Error("no translator read the switch");
      }
      // The translator stops reading and writing and its input closes before it answers the switch. The child is not
      // reported ended: the failed write is what tells the launcher it stopped taking input.
      const stopping = translator.stop();
      gate.resolve();
      await stopping;
      translator.process.closeInput();
      host.send(`${CONTEXT_ASK}\n`);
      await until(
        () => answersTo(seen(), "to-gemini").length > 0,
        "Desktop heard the switch's answer",
        ANSWER_WAIT_TRIES,
      );
      await until(() => host.started.length === THIRD, "the program the switch replaced started again");
      const back = await afterRefusal(scene, "to-gemini");
      expect(back).toMatchObject({ ...BACK_ON_FABLE, answers: [ENDED_UNANSWERED] });
      expect(answersTo(seen(), "ctx-1")).toEqual([
        expect.stringContaining("The program was restarted before it answered"),
      ]);
      expect(await nextAnsweredBy(scene, back.restarted)).toEqual(ANSWERED_BY_CLAUDE);
      expect(host.started).toHaveLength(THIRD);
      expect(translator.process.signals).toContain("SIGTERM");
      expect(await endWith(scene, back.restarted)).toBe(0);
    },
    { gate: gate.promise },
  );
});
