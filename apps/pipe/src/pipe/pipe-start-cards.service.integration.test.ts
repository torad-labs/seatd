import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { answerLine, untilRead } from "./_pipe-mode-scene.ts";
import { until } from "./_pipe-scene.ts";
import {
  type AskerScene,
  answerRecording,
  cardStartCall,
  desktopControl,
  dismissCall,
  inAskerScene,
  launchChild,
  onChild,
  SESSION_SERVER,
  startAnswered,
  startCall,
  startedText,
} from "./_pipe-start-gate-scene.ts";
import {
  CARD,
  CHILD,
  FABLE_LAUNCH,
  kept,
  leaveCard,
  leaveNotice,
  leftIn,
  NEON,
  NOW_MS,
  OPUS,
  OPUS_TAGGED,
  SOL,
  TITLE,
} from "./_pipe-start-scene.ts";
import { answersRead, callsOn } from "./_pipe-start-seen.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";

/*
 * A session that starts later than the call that asked for it, from a proposal card (32-pipe-seats.md section 2.1).
 * A click names no card, so what a card asked is taken only by a session that can only be that card's: the one
 * waiting card of its family whose title names the session's process. It is put only where Desktop launched the
 * proposer's own model, the sign that it dropped the one asked: a model a person picked on the card stays. What a
 * card asked goes when the card goes, and is never taken by a session a call started.
 */

const OTHER_CARD = "task_cd34ef56";
const SIBLING = "local_9b2e4d10-3c5f-4a77-9e21-6f0d8c1b2a34";
const TWO_CALLS = 2;
const SEVEN_DAYS_MS = 604_800_000;

function proposedText(card: string = CARD): string {
  return `Proposed "${TITLE}" (task_id: ${card}). The user sees a card and nothing runs until they start it. It expires in 7 days unless started.`;
}

/** The program proposes a card that asks for `model`, and Desktop answers that it shows the card `card`. */
async function propose(
  scene: AskerScene,
  requestId: string,
  proposal: { readonly model?: string; readonly effort?: string; readonly card?: string },
): Promise<string> {
  const { model, effort, card } = proposal;
  const before = callsOn(scene.seen(), SESSION_SERVER).length;
  scene.program.say(startCall(requestId, { model, effort, initiation: "own_initiative" }));
  await until(() => callsOn(scene.seen(), SESSION_SERVER).length > before, "Desktop read the proposal");
  scene.host.send(`${mcpReplyLine(requestId, proposedText(card))}\n`);
  await until(
    () => answersRead(scene.program, requestId).length === 1,
    "the card's answer reached the program",
  );
  return answersRead(scene.program, requestId)[0]?.text ?? "";
}

test("a direct start leaves its namesake card for a later click, which runs and records the proposed model", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const told = await propose(scene, "ask-1", { model: NEON });
    const [card] = kept(scene.store, "k");
    expect(Number(card?.expiresAtMs) - Number(card?.madeAtMs)).toBe(SEVEN_DAYS_MS);
    scene.program.say(startCall("ask-2"));
    await until(
      () => callsOn(scene.seen(), SESSION_SERVER).length === TWO_CALLS,
      "Desktop read the direct start",
    );
    const direct = await startAnswered(scene, "ask-2", { model: FABLE_LAUNCH, child: SIBLING });
    expect(direct).toContain(`--model=${FABLE_LAUNCH}`);
    expect(kept(scene.store, "k")).toHaveLength(1);
    const launched = await launchChild(scene.store, FABLE_LAUNCH);
    const [recorded] = await answerRecording(scene, 1);

    expect(told.startsWith(proposedText())).toBe(true);
    expect(told).toContain("its session starts on that when the card is started");
    expect(told).toContain(`the card may not show "${NEON}"`);
    expect(told).toContain("when the user picks another model there");
    expect(launched.join(" ")).toContain(`--model=${NEON}`);
    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: NEON }) });
    expect(kept(scene.store, "k")).toEqual([]);
  });
});

test("a card's session is matched against the model its proposer runs on at the click, not at the proposal", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    await propose(scene, "ask-1", { model: NEON });
    scene.host.send(`${desktopControl("model-1", { subtype: "set_model", model: OPUS })}\n`);
    await untilRead(scene.program, "model-1");
    scene.program.say(answerLine("model-1", "success"));
    await until(() => kept(scene.store, "m")[0]?.askerModel === OPUS, "the proposer said its new model");

    expect((await launchChild(scene.store, OPUS)).join(" ")).toContain(`--model=${NEON}`);
  });
});

test("starting a card by id reports the model actually put on argv, without imposing a window", async () => {
  for (const [model, asked, expected, notes, forbidden] of [
    [FABLE_LAUNCH, NEON, NEON, [`started on "${NEON}" before its first turn`], []],
    [
      OPUS,
      OPUS_TAGGED,
      OPUS,
      [
        `runs on "${OPUS}", not "${OPUS_TAGGED}"`,
        "a card's session keeps the context window Desktop launched it with",
      ],
      ["as asked", "could not put that model"],
    ],
  ] as const) {
    await inAskerScene({ model }, async (scene) => {
      const { program, seen } = scene;
      await propose(scene, "ask-1", { model: asked });
      program.say(cardStartCall("ask-2", CARD));
      await until(
        () => callsOn(seen(), SESSION_SERVER).length === TWO_CALLS,
        "Desktop read the card's start",
      );
      const launched = await startAnswered(scene, "ask-2", { model });
      if (model !== expected) {
        await answerRecording(scene, 1);
      }
      await until(() => answersRead(program, "ask-2").length === 1, "the answer reached the program");
      expect(launched, asked).toContain(`--model=${expected} `);
      expect(kept(scene.store, "k"), asked).toEqual([]);
      const [answer] = answersRead(program, "ask-2");
      for (const note of notes) {
        expect(answer?.text, asked).toContain(note);
      }
      for (const note of forbidden) {
        expect(answer?.text, asked).not.toContain(note);
      }
    });
  }
});

test("a card that is withdrawn takes what it asked with it, and one Desktop keeps does not", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    await propose(scene, "ask-1", { model: NEON });

    program.say(dismissCall("drop-1", CARD));
    host.send(`${mcpReplyLine("drop-1", "Not withdrawn: the user edited the message, so it stays.")}\n`);
    await until(() => answersRead(program, "drop-1").length === 1, "the first dismissal's answer");
    expect(kept(store, "k")).toHaveLength(1);

    program.say(dismissCall("drop-2", CARD));
    await until(() => seen().some((line) => line.includes("drop-2")), "Desktop read the dismissal");
    host.send(`${mcpReplyLine("drop-2", "Withdrawn.")}\n`);
    await until(() => answersRead(program, "drop-2").length === 1, "the second dismissal's answer");
    expect(leftIn(store)).toEqual([]);
  });
});
test("an offer's session never takes what a waiting card of its title asked, and that card's session still does", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, seen, store } = scene;
    await propose(scene, "ask-1", { model: NEON });
    program.say(startCall("ask-2", { initiation: "offer", prompt: undefined }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === TWO_CALLS, "Desktop read the offer");
    const offered = await launchChild(store, FABLE_LAUNCH, { child: SIBLING });
    host.send(
      `${mcpReplyLine("ask-2", `The user chose "New session" for "${TITLE}" (task_id: ${OTHER_CARD}).`)}\n`,
    );
    await until(() => answersRead(program, "ask-2").length === 1, "the offer's answer reached the program");
    program.say(cardStartCall("ask-3", OTHER_CARD, { prompt: "Audit the start path and report." }));
    await until(() => callsOn(seen(), SESSION_SERVER).length > TWO_CALLS, "Desktop read the brief");
    host.send(`${mcpReplyLine("ask-3", startedText(SIBLING))}\n`);
    await until(() => answersRead(program, "ask-3").length === 1, "the brief's answer reached the program");

    expect(offered.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
    expect(kept(store, "k")).toHaveLength(1);
    expect(kept(store, "a")).toEqual([]);
    expect((await launchChild(store, FABLE_LAUNCH)).join(" ")).toContain(`--model=${NEON}`);
  });
});

test("a model the user picked on an offer's card stays when the brief for that session names another", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, seen, store } = scene;
    program.say(startCall("ask-1", { initiation: "offer", prompt: undefined }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the offer");
    host.send(
      `${mcpReplyLine("ask-1", `The user chose "New session" for "${TITLE}" (task_id: ${CARD}).`)}\n`,
    );
    await until(() => answersRead(program, "ask-1").length === 1, "the offer's answer reached the program");
    const launched = await launchChild(store, SOL);
    program.say(cardStartCall("ask-2", CARD, { prompt: "Audit the start path and report.", model: NEON }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === TWO_CALLS, "Desktop read the brief");
    host.send(`${mcpReplyLine("ask-2", startedText(CHILD))}\n`);
    await until(() => answersRead(program, "ask-2").length === 1, "the brief's answer reached the program");

    expect(launched.join(" ")).toContain(`--model=${SOL}`);
    expect(leftIn(store)).toEqual([]);
    const [answer] = answersRead(program, "ask-2");
    expect(answer?.text).toContain(`keeps what it started on ("${SOL}"`);
    expect(answer?.text).toContain(`not "${NEON}"`);
  });
});

test("a card clicked while another call of its line is unanswered starts on the card's model at once, and its record goes", async () => {
  const store = createMemoryStartRecords();
  leaveCard(store, { model: SOL });
  leaveNotice(store, { title: "Port the parser", model: NEON }, SIBLING);
  const clicked = await launchChild(store, FABLE_LAUNCH);
  leaveCard(store, { model: NEON, madeAtMs: NOW_MS + 1 }, OTHER_CARD);
  const next = await launchChild(store, FABLE_LAUNCH, { child: SIBLING });

  expect(clicked.join(" ")).toContain(`--model=${SOL}`);
  expect(next.join(" ")).toContain(`--model=${NEON}`);
  expect(kept(store, "k")).toEqual([]);
  expect(kept(store, "n")).toHaveLength(1);
});

test("same-title cards can each be applied only when their requests agree", async () => {
  for (const [secondModel, expected] of [
    [SOL, FABLE_LAUNCH],
    [NEON, NEON],
  ] as const) {
    await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
      await propose(scene, "ask-1", { model: NEON });
      const told = await propose(scene, "ask-2", { model: secondModel, card: OTHER_CARD });
      for (const note of [
        "another waiting card has this title and asks for something else",
        "neither session will be put on what was asked",
        "under a title of its own",
      ]) {
        expect(told.includes(note), note).toBe(secondModel !== NEON);
      }
      for (const child of [CHILD, SIBLING]) {
        const launched = await launchChild(scene.store, FABLE_LAUNCH, { child });
        expect(launched, `${secondModel} for ${child}`).toContain(`--model=${expected}`);
      }
      expect(kept(scene.store, "k").length === 0, secondModel).toBe(secondModel === NEON);
    });
  }
});

test("a proposer outside bypass permissions mode is told its card starts on what the card shows", async () => {
  await inAskerScene({ model: FABLE_LAUNCH, mode: "acceptEdits" }, async (scene) => {
    const told = await propose(scene, "ask-1", { model: NEON, effort: "high" });
    expect(told).toContain(`"${NEON}" at high effort`);
    expect(told).toContain("pick the model on the card");
    const launched = await launchChild(scene.store, FABLE_LAUNCH);

    expect(told).toContain("not in bypass permissions mode");
    expect(launched.join(" ")).toContain(`--model=${FABLE_LAUNCH}`);
  });
});

test("a card proposed by a launcher that was since restarted still starts on its model, and Desktop records it", async () => {
  const store = createMemoryStartRecords();
  await inAskerScene({ model: FABLE_LAUNCH, store }, async (scene) => {
    await propose(scene, "ask-1", { model: NEON });
  });
  await inAskerScene({ model: FABLE_LAUNCH, store }, async (scene) => {
    const launched = await launchChild(store, FABLE_LAUNCH);
    const [recorded] = await answerRecording(scene, 1);

    expect(launched.join(" ")).toContain(`--model=${NEON}`);
    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: NEON }) });
  });
});

test("a proposal mentioning another start remains a card until clicked and respects the user's model choice", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, seen, store } = scene;
    program.say(startCall("ask-1", { model: NEON, initiation: "own_initiative" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the proposal");
    host.send(`${mcpReplyLine("ask-1", `${proposedText()} Also still waiting: ${startedText(CHILD)}`)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the card's answer reached the program");

    expect(kept(store, "k")).toHaveLength(1);
    expect(kept(store, "a")).toEqual([]);
    const launched = await launchChild(store, SOL);
    expect(launched.join(" ")).toContain(`--model=${SOL}`);
    expect(kept(store, "k")).toEqual([]);
  });
});
