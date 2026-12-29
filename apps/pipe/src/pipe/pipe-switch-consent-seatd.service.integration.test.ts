import { expect, test } from "bun:test";
import { ERROR_CODE, REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { manualPipeTimer } from "./_manual-pipe-timer.ts";
import {
  answerDrain,
  answerInitialize,
  FABLE,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  SET_FABLE,
  typed,
} from "./_pipe-clear-scene.ts";
import { isWithdrawn, pick, runs, type ShownCard, untilAsked } from "./_pipe-consent-scene.ts";
import { PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, switchPlan } from "./_pipe-switch-scene.ts";
import { DESKTOP_SET_MODEL_TIMEOUT_MS } from "./pipe-control.service.ts";

/*
 * seatd while the launcher's question before a switch or a clear stands, which can be for hours. The program runs on
 * and the launcher goes on asking for lines, so seatd is told of no replacement: a message goes in at once before a
 * switch, and is handed back at once before a clear, which seatd offers again.
 */

const SERVER = { id: "bg-1", words: "bun run dev" };
const PEER_UUID = "0d1e2f30-0000-4000-8000-0000000000e2";
const PEER_LINE = typed("The build is green", "", PEER_UUID);
const ARGS = launchArgsOn(GEMINI);
const SIGTERM_EXIT = 143;
const OFFERS = ["41", "42", "43"];

type Session = Parameters<Parameters<typeof onSession>[1]>[0];

/** A session on a translator that runs a command, with `line` typed and the question about it shown. */
async function onQuestion(
  line: string,
  body: (session: Session, card: ShownCard) => Promise<void>,
): Promise<void> {
  await onSession(
    ARGS,
    async (session) => {
      session.first?.say(initOf(OLD_ID, GEMINI));
      await runs(session, [SERVER]);
      session.host.send(`${line}\n`);
      await body(session, await untilAsked(session.seen));
    },
    { hasSeatdLines: true },
  );
}

/** seatd hands the launcher the message as line `id`, and hears what became of it. */
async function handsOver({ daemon }: Session, id: string, word: "written" | "unwritten"): Promise<JsonValue> {
  daemon.offer({ ok: true, result: { id, line: PEER_LINE } }, "pipeInput");
  const said = (): readonly JsonValue[] => daemon.sent("pipeInput").filter((args) => args[word] === id);
  await until(() => said().length > 0, `line ${id} was ${word}`);
  return said()[0] ?? null;
}

function kindsReported({ daemon }: Session): readonly string[] {
  return daemon.reports().map((event) => event.kind);
}

test("a message seatd has while a switch waits for an answer goes to the program that runs on", async () => {
  await onQuestion(SET_FABLE, async (session, card) => {
    const { first, host, running, seen } = session;
    await handsOver(session, "41", "written");
    expect(inputOf(first)).toContain(PEER_UUID);
    expect(kindsReported(session)).toEqual(["started"]);
    expect(isWithdrawn(seen(), card)).toBe(false);
    first?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
    expect(host.started).toHaveLength(1);
  });
});

test("a message seatd has while a clear waits for an answer is handed back each time, and goes in after the clear", async () => {
  await onQuestion(typed("/clear"), async (session, card) => {
    const { first, host, running } = session;
    for (const id of OFFERS) {
      expect(await handsOver(session, id, "unwritten")).toMatchObject({
        unwrittenReason: expect.stringContaining("nothing of it was written"),
      });
    }
    expect(kindsReported(session)).toEqual(["started"]);
    pick(host, card, "Clear now");
    await answerDrain(first);
    await until(() => host.started.length === 2, "cleared");
    const [, fresh] = host.started;
    await until(() => inputOf(fresh).includes('"initialize"'), "the fresh translator's input");
    answerInitialize(fresh);
    await handsOver(session, "44", "written");
    expect(inputOf(fresh)).toContain(PEER_UUID);
    expect(inputOf(first)).not.toContain(PEER_UUID);
    fresh?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a question stands through a restart of seatd, and its answer is carried out under the new one", async () => {
  await onQuestion(SET_FABLE, async (session, card) => {
    const { daemon, first, host, running, seen } = session;
    daemon.restart({ pipeSpawn: switchPlan(PROGRAM, ARGS), pipeInput: [] });
    await until(() => daemon.sent("pipeSpawn").length === 2, "registered again");
    expect(daemon.sent("pipeSpawn").at(-1)?.adopt).toMatchObject({ replacement: 0, conversationSince: 0 });
    await handsOver(session, "41", "written");
    expect(isWithdrawn(seen(), card)).toBe(false);
    pick(host, card, "Switch now");
    await answerDrain(first);
    await until(() => host.started.length === 2, "switched");
    const [, next] = host.started;
    await acceptSwitch(next, "r-fable");
    await until(() => kindsReported(session).at(-1) === "replaced", "seatd was told");
    expect(daemon.reports().slice(1)).toEqual([
      { kind: "replacing", keepsConversation: true },
      { kind: "replaced", pid: next?.pid ?? 0, conversationSince: 0 },
    ]);
    next?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a seat killed with no launcher connected ends its program and its question, and nothing is switched", async () => {
  await onQuestion(SET_FABLE, async (session, card) => {
    const { daemon, first, host, running, seen } = session;
    const reason = `pipeSpawn adopt refused: ${REFUSAL_REASON.seatKilled}, so a program started for it since is ended`;
    daemon.restart({ pipeSpawn: { ok: false, error: ERROR_CODE.backendDenied, reason } });
    await until(() => first?.signals.includes("SIGTERM") === true, "the program was told to end");
    first?.end({ code: undefined, signal: "SIGTERM" });
    expect(await running).toBe(SIGTERM_EXIT);
    expect(isWithdrawn(seen(), card)).toBe(true);
    expect(seen().filter((line) => line.includes('"r-fable"'))).toHaveLength(1);
    expect(host.started).toHaveLength(1);
  });
});

test("a set-model seatd sends while a switch waits for an answer hears what the switch waits for", async () => {
  const timer = manualPipeTimer();
  await onSession(
    ARGS,
    async (session) => {
      const { daemon, first, host, running, seen } = session;
      first?.say(initOf(OLD_ID, GEMINI));
      await runs(session, [SERVER]);
      host.send(`${SET_FABLE}\n`);
      await untilAsked(seen);
      const control = { id: "c-1", kind: "desktopSetModel", hostSession: "self", model: FABLE };
      daemon.offer({ ok: true, result: { control } }, "pipeInput");
      await until(() => seen().some((line) => line.includes("set_session_model")), "Desktop was asked");
      timer.advance(DESKTOP_SET_MODEL_TIMEOUT_MS);
      const told = (): readonly JsonValue[] =>
        daemon.sent("pipeInput").flatMap(({ controlResult }) => controlResult ?? []);
      await until(() => told().length === 1, "seatd heard how it ended");
      expect(told()[0]).toMatchObject({
        id: "c-1",
        errorKind: "uncertain",
        reason: expect.stringContaining(
          `still runs to end: ${SERVER.words}. The person is asked in the session`,
        ),
      });
      first?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { hasSeatdLines: true, timer },
  );
});
