import { expect, test } from "bun:test";
import { mcpReplyLine } from "./_pipe-launch-conformance-helpers.ts";
import { until } from "./_pipe-scene.ts";
import {
  answerRecording,
  answersRead,
  CARD,
  callsOn,
  cardStartCall,
  dismissCall,
  inAskerScene,
  kept,
  launchChild,
  onChild,
  SESSION_SERVER,
  STARTED_TEXT,
  startCall,
} from "./_pipe-start-gate-scene.ts";
import { FABLE_LAUNCH, NEON, TITLE } from "./_pipe-start-scene.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";

/*
 * A session that starts later than the call that asked for it (32-pipe-seats.md section 2.1): from a proposal card
 * a person clicks days on, from a card started by its id, or from an offer the user accepts. What the card asked is
 * kept under the card, removed when the card is withdrawn, and Desktop records the model when the session starts,
 * whether or not the launcher that asked is the one still running.
 */

const PROPOSED_TEXT = `Proposed "${TITLE}" (task_id: ${CARD}). The user sees a card.`;
const ACCEPTED_TEXT = `The user chose "New session" for "${TITLE}" (task_id: ${CARD}). Write its brief now: call start_session once more with exactly proposal_id "${CARD}", prompt and background.`;

test("a card's session, started days later by a click, starts on the model its card asked for and is recorded", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON, initiation: "own_initiative" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the call");
    const proposed = mcpReplyLine("ask-1", PROPOSED_TEXT);
    host.send(`${proposed}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the card's answer reached the program");
    expect(answersRead(program, "ask-1")[0]?.line).toBe(proposed);
    expect(kept(store, "i")).toMatchObject([{ model: NEON, taskId: CARD }]);

    expect(launchChild(store, FABLE_LAUNCH)).toContain(`--model=${NEON}`);
    const [recorded] = await answerRecording(scene, 1);
    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: NEON }) });
    await until(() => store.names().length === 0, "the claim was read");
  });
});

test("a card started by its id tells the program what the session started on, from what the card asked", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON, initiation: "own_initiative" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the proposal");
    host.send(`${mcpReplyLine("ask-1", PROPOSED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the card's answer reached the program");

    program.say(cardStartCall("ask-2", CARD));
    await until(() => callsOn(seen(), SESSION_SERVER).length > 1, "Desktop read the card's start");
    launchChild(store, FABLE_LAUNCH);
    host.send(`${mcpReplyLine("ask-2", STARTED_TEXT)}\n`);
    await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-2").length === 1, "the answer reached the program");

    expect(answersRead(program, "ask-2")[0]?.text).toContain(`started on "${NEON}" before its first turn`);
  });
});

test("a card that is withdrawn takes its intent with it, and one Desktop keeps does not", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON, initiation: "own_initiative" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the proposal");
    host.send(`${mcpReplyLine("ask-1", PROPOSED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the card's answer reached the program");

    program.say(dismissCall("drop-1", CARD));
    host.send(`${mcpReplyLine("drop-1", "Not withdrawn: the user edited the message, so it stays.")}\n`);
    await until(() => answersRead(program, "drop-1").length === 1, "the first dismissal's answer");
    expect(kept(store, "i")).toHaveLength(1);

    program.say(dismissCall("drop-2", CARD));
    await until(() => seen().some((line) => line.includes("drop-2")), "Desktop read the dismissal");
    host.send(`${mcpReplyLine("drop-2", "Withdrawn.")}\n`);
    await until(() => answersRead(program, "drop-2").length === 1, "the second dismissal's answer");
    expect(store.names()).toEqual([]);
  });
});

test("an offer the user accepts keeps the model it asked for, for the session its brief then starts", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async (scene) => {
    const { program, host, store, seen } = scene;
    program.say(startCall("ask-1", { model: NEON, initiation: "offer", prompt: undefined }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the offer");
    host.send(`${mcpReplyLine("ask-1", ACCEPTED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the offer's answer reached the program");
    expect(kept(store, "i")).toMatchObject([{ model: NEON, taskId: CARD }]);

    program.say(cardStartCall("ask-2", CARD, { prompt: "Audit the start path and report." }));
    await until(() => callsOn(seen(), SESSION_SERVER).length > 1, "Desktop read the brief");
    expect(launchChild(store, FABLE_LAUNCH)).toContain(`--model=${NEON}`);
    host.send(`${mcpReplyLine("ask-2", STARTED_TEXT)}\n`);
    await answerRecording(scene, 1);
    await until(() => answersRead(program, "ask-2").length === 1, "the answer reached the program");

    expect(answersRead(program, "ask-2")[0]?.text).toContain(`started on "${NEON}"`);
  });
});

test("an offer the user turns down leaves nothing behind", async () => {
  await inAskerScene({ model: FABLE_LAUNCH }, async ({ program, host, store, seen }) => {
    program.say(startCall("ask-1", { model: NEON, initiation: "offer", prompt: undefined }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the offer");
    const here = `The user chose "Do it here" (task_id: ${CARD}): do the task in this session now.`;
    host.send(`${mcpReplyLine("ask-1", here)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the offer's answer reached the program");

    expect(store.names()).toEqual([]);
  });
});

test("a session a launcher asked for before it was restarted is still recorded when it starts", async () => {
  const store = createMemoryStartRecords();
  await inAskerScene({ model: FABLE_LAUNCH, store }, async ({ program, host, seen }) => {
    program.say(startCall("ask-1", { model: NEON, initiation: "own_initiative" }));
    await until(() => callsOn(seen(), SESSION_SERVER).length === 1, "Desktop read the proposal");
    host.send(`${mcpReplyLine("ask-1", PROPOSED_TEXT)}\n`);
    await until(() => answersRead(program, "ask-1").length === 1, "the card's answer reached the program");
  });
  await inAskerScene({ model: FABLE_LAUNCH, store }, async (scene) => {
    expect(launchChild(store, FABLE_LAUNCH)).toContain(`--model=${NEON}`);
    const [recorded] = await answerRecording(scene, 1);

    expect(recorded).toMatchObject({ tool: "set_session_model", args: onChild({ model: NEON }) });
  });
});
