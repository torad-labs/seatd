import { expect, test } from "bun:test";
import { inputOf, OLD_ID } from "./_pipe-clear-scene.ts";
import { answersReadCheck, cardsIn, runs } from "./_pipe-consent-scene.ts";
import { answersCall, onLateSession, setsModel } from "./_pipe-late-start-scene.ts";
import { until } from "./_pipe-scene.ts";
import { kept, leaveAddressed, NEON, OPUS } from "./_pipe-start-scene.ts";
import { acceptSwitch } from "./_pipe-switch-scene.ts";

/*
 * A model another session asked for once this one's first turn ran, through the whole launcher. Nobody at this
 * session picked it, so it ends nothing: neither the background commands and subagents of the program, nor a turn.
 */

const SERVER = { id: "bg-1", words: "bun run dev" };
const NEXT = '{"type":"user","uuid":"next-1","message":{"role":"user","content":"And this."}}';
const PAUSE_MS = 30;

test("a model asked for late is set once the turn is over and what the program runs has ended, asking nobody", async () => {
  await onLateSession(async (session) => {
    const { host, first, store, seen, asked, endTurn } = session;
    leaveAddressed(store, { model: NEON });
    await until(() => kept(store, "a").length === 0, "the launcher took what was asked");
    await runs(session, [SERVER]);
    await endTurn();
    await Bun.sleep(PAUSE_MS);
    expect(asked()).toEqual([]);

    await runs(session, []);
    await until(() => asked().length === 1, "Desktop is asked to set the model");
    expect(asked()[0]).toMatchObject({ tool: "set_session_model", args: { model: NEON } });
    setsModel(host, asked()[0], "late-1");
    await answersReadCheck(first);
    await until(() => host.started.length === 2, "the session moved to the model asked");
    expect(host.started[1]?.argv).toContain("--agy");
    await acceptSwitch(host.started[1], "late-1");
    answersCall(host, asked()[0]);
    expect(cardsIn(seen())).toEqual([]);
  });
});

test("a turn, or a command, that starts before Desktop sends the late model is not ended by it", async () => {
  await onLateSession(async (session) => {
    const { host, first, store, seen, asked, endTurn } = session;
    leaveAddressed(store, { model: NEON });
    await endTurn();
    await until(() => asked().length === 1, "Desktop is asked to set the model");
    host.send(`${NEXT}\n`);
    await until(() => inputOf(first).includes("next-1"), "the person's next message runs");
    setsModel(host, asked()[0], "late-1");
    await answersReadCheck(first);
    await runs(session, [SERVER]);
    await endTurn();
    await Bun.sleep(PAUSE_MS);
    expect(host.started).toHaveLength(1);
    await runs(session, []);
    await answersReadCheck(first, 2);
    await until(() => host.started.length === 2, "the session moved once both were over");
    await acceptSwitch(host.started[1], "late-1");
    answersCall(host, asked()[0]);
    expect(cardsIn(seen())).toEqual([]);
    expect(seen().join("\n")).not.toContain(`"is_error":true,"session_id":"${OLD_ID}"`);
  });
});

test("a model the person picks during the first turn stays: the one asked for late is not set", async () => {
  await onLateSession(async ({ host, first, store, asked, endTurn }) => {
    leaveAddressed(store, { model: NEON });
    setsModel(host, { requestId: "", tool: "", args: { model: OPUS } }, "picked-1");
    await until(() => inputOf(first).includes('"picked-1"'), "the pick reached the program");
    await endTurn();
    await Bun.sleep(PAUSE_MS);
    expect(asked()).toEqual([]);
  });
});
