import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { GEMINI, launchArgsOn } from "./_pipe-clear-scene.ts";
import {
  ACCEPTED,
  ASK,
  BOTH_TOKENS,
  FIRST_TOKENS,
  identity,
  launch,
  NEXT,
  PLAN,
  RESULT,
} from "./_pipe-meter-scene.ts";
import { desktopReplyLine } from "./_pipe-question-scene.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { cliArgv, switchPlan } from "./_pipe-switch-scene.ts";
import { BRIEF, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";

const REPLACEMENT_RESULTS = 4;
const TRANSLATED_RESULTS = 3;
const WINDOW_TOKENS = 8;
const SHOWN_MESSAGE = "0d1e2f30-0000-4000-8000-0000000000c3";
const SHOWN = `{"type":"user","uuid":"${SHOWN_MESSAGE}","isReplay":true,"message":{"role":"user","content":"hi"}}`;
const CONTEXT = '{"type":"control_request","request_id":"c","request":{"subtype":"get_context_usage"}}';
const WINDOW =
  '{"type":"control_response","response":{"request_id":"c","subtype":"success","response":{"totalTokens":8}}}';

test("Desktop sends only open prompt counts, unique turn totals and the measured window", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    const { daemon, host } = scene;
    await until(() => latest()?.questions === 0, "a registered child with no questions");
    const [child] = host.started;
    const native = { ...identity(child?.pid), isMetered: true };
    host.send(`${INITIALIZE}\n`);
    child?.say(ASK);
    await until(() => latest()?.questions === 1, "an open prompt");
    expect(latest()).toEqual({ ...native, results: 0, isTurnOpen: true, questions: 1 });
    host.send(`${desktopReplyLine("ask", "allow")}\n`);
    await until(() => latest()?.questions === 0, "Desktop answered");
    host.send(`${CONTEXT}\n`);
    await until(() => child?.read?.join("").includes(CONTEXT) === true, "Desktop asked about context");
    child?.say(WINDOW);
    // A replay of a settled request and an unsolicited reply must not replace the measured window.
    child?.say(WINDOW.replace(":8", ":81"));
    child?.say(WINDOW.replace('"c"', '"unknown"').replace(":8", ":82"));
    child?.say(ASK);
    child?.say(RESULT);
    await until(() => latest()?.tokens === FIRST_TOKENS, "the turn ended");
    const settled = { ...native, results: 1, isTurnOpen: false, questions: 0 };
    expect(latest()).toEqual({ ...settled, tokens: FIRST_TOKENS, contextTokens: 8 });
    child?.say(NEXT);
    child?.say(RESULT);
    child?.say(NEXT.replace("d746", "b746").replace('"output_tokens":2', '"output_tokens":-2'));
    child?.say(ASK.replace('"ask"', '"ask-again"'));
    await until(() => latest()?.questions === 1, "the next prompt");
    const open = {
      ...native,
      results: 3,
      isTurnOpen: true,
      questions: 1,
      tokens: BOTH_TOKENS,
      costUsd: 1,
      contextTokens: 8,
    };
    expect(latest()).toEqual(open);
    daemon.restart({ pipeSpawn: PLAN, fleetMeter: ACCEPTED });
    await until(() => daemon.sent("pipeSpawn").length === 2, "the child was adopted");
    await until(
      () =>
        daemon.requests("fleetMeter").at(-1)?.connection === daemon.requests("pipeSpawn").at(-1)?.connection,
      "the same snapshot on the new registration",
    );
    expect(latest()).toEqual(open);
    expect(await finish()).toBe(0);
  });
});

test("withdrawals and an answer through seatd close only their own prompts", async () => {
  const script = { fleetMeter: ACCEPTED, hasPipeControl: true, pipeInput: [] };
  await inScene(script, async (scene) => {
    const { daemon, host } = scene;
    host.send(`${INITIALIZE}\n`);
    const { finish, latest } = launch(scene);
    await until(() => daemon.sent("pipeInput").length > 0, "ready to answer");
    const [child] = host.started;
    child?.say(ASK);
    child?.say(ASK);
    child?.say(ASK.replace('"ask"', '"other"'));
    await until(() => latest()?.questions === 2, "two prompts, not three");
    child?.say('{"type":"control_cancel_request","request_id":"other"}');
    await until(() => latest()?.questions === 1, "one withdrawn");
    daemon.offer({ ok: true, result: { control: { id: "deny", kind: "answerQuestion", deny: true } } });
    await until(() => latest()?.questions === 0, "the other answered");
    expect(child?.read?.join("")).toContain('"behavior":"deny"');
    expect(await finish()).toBe(0);
  });
});

test("an unanswered meter does not impede either stream and coalesces to the latest snapshot", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: "never" }, async (scene) => {
    const { daemon, host } = scene;
    const { finish, seen } = launch(scene);
    const snapshots = (): readonly JsonObject[] => daemon.sent("fleetMeter");
    await until(() => snapshots().length > 0, "the first snapshot held");
    const [child] = host.started;
    child?.say(ASK);
    child?.say(RESULT);
    child?.say(NEXT);
    host.send(`${INITIALIZE}\n`);
    await until(() => seen().includes(NEXT), "output delivered");
    await until(() => child?.read?.join("").includes(INITIALIZE) === true, "input delivered");
    daemon.offer(ACCEPTED);
    await until(() => snapshots().at(-1)?.tokens === BOTH_TOKENS, "coalesced while held");
    expect(snapshots().at(-1)?.results).toBe(2);
    expect(snapshots().map(({ questions, tokens }) => [questions, tokens])).toEqual([
      [0, undefined],
      [0, BOTH_TOKENS],
    ]);
    daemon.restart({ pipeSpawn: PLAN });
    expect(await finish()).toBe(0);
  });
});

test("a replacement starts with no prompts or window and keeps only proven registration spend", async () => {
  const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS, undefined, { pipeUsage: "turn" });
  await inScene({ pipeSpawn, fleetMeter: ACCEPTED }, async (scene) => {
    const { daemon, host } = scene;
    host.send(`${INITIALIZE}\n${CONTEXT}\n`);
    const { finish, latest } = launch(scene, cliArgv(daemon.root, PROGRAM, PLAIN_ARGS));
    await until(() => host.started[0]?.read?.join("").includes(CONTEXT) === true, "context requested");
    const [first] = host.started;
    first?.say(WINDOW);
    first?.say(RESULT);
    first?.say(ASK);
    const isOpen = (): boolean => latest()?.questions === 1 && latest()?.tokens === FIRST_TOKENS;
    await until(isOpen, "the original prompt");
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === 2, "replacement started");
    const [, child] = host.started;
    await until(() => latest()?.pid === child?.pid, "replacement registered");
    const replaced = { ...identity(child?.pid), questions: 0, tokens: 19 };
    expect(latest()).toEqual({ ...replaced, results: 1, isTurnOpen: false, isMetered: false });
    child?.say(NEXT);
    child?.say(ASK);
    await until(() => latest()?.questions === 1, "the replacement prompt");
    expect(latest()).toMatchObject({ isMetered: false, isTurnOpen: true, tokens: FIRST_TOKENS });
    expect(latest()).not.toHaveProperty("costUsd");
    // The translator also emits context and last-step usage in result frames. Only prompt totals count.
    const prompt = NEXT.replace("d746", "1746").replace(
      '"type":"result"',
      '"type":"result","seatd_usage_source":"acp-prompt"',
    );
    child?.say(prompt);
    child?.say(prompt);
    child?.say(RESULT.replace("271f", "111f"));
    await until(() => latest()?.results === REPLACEMENT_RESULTS, "all distinct results");
    expect(latest()).toMatchObject({ isMetered: true, tokens: BOTH_TOKENS, questions: 0 });
    expect(latest()).not.toHaveProperty("costUsd");
    expect(await finish()).toBe(0);
  });
});

test("translator results can measure the window without charging it, or carry an independent prompt total", async () => {
  const args = launchArgsOn(GEMINI);
  const pipeSpawn = switchPlan(PROGRAM, args, undefined, { pipeUsage: "turn" });
  await inScene({ pipeSpawn, fleetMeter: ACCEPTED }, async (scene) => {
    const { daemon, host } = scene;
    const { finish, latest } = launch(scene, cliArgv(daemon.root, PROGRAM, args));
    await until(() => latest()?.isMetered === false, "translated from launch");
    const [child] = host.started;
    const context = RESULT.replace('"type":"result"', '"type":"result","seatd_context_tokens":8100');
    child?.say(context);
    await until(() => latest()?.results === 1, "a context-only sample");
    expect(latest()).toMatchObject({ contextTokens: 8100, isMetered: false });
    expect(latest()).not.toHaveProperty("tokens");
    const prompt = NEXT.replace(
      '"type":"result"',
      '"type":"result","seatd_context_tokens":120,"seatd_usage_source":"acp-prompt","seatd_usage_tokens":27',
    );
    child?.say(prompt);
    child?.say(prompt);
    child?.say(context);
    child?.say(prompt.replace("d746", "b746").replace(":27,", ":-1,").replace(":120,", ":0,"));
    await until(() => latest()?.results === TRANSLATED_RESULTS, "duplicates and invalid readings processed");
    expect(latest()).toMatchObject({ tokens: 27, contextTokens: 120, isMetered: true });
    expect(latest()).not.toHaveProperty("costUsd");
    expect(await finish()).toBe(0);
  });
});

test("a finished turn shown again while a question waits leaves the turn open for the question", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    const { host } = scene;
    await until(() => latest()?.questions === 0, "a registered child with no questions");
    const [child] = host.started;
    host.send(`${INITIALIZE}\n`);
    child?.say(SHOWN);
    child?.say(RESULT);
    child?.say(ASK);
    await until(() => latest()?.questions === 1 && latest()?.results === 1, "a question after the turn");
    expect(latest()).toMatchObject({ isTurnOpen: true, tokens: FIRST_TOKENS });
    // The program shows the finished turn again, echo and result. The question still waits on a person.
    child?.say(SHOWN);
    child?.say(RESULT);
    host.send(`${CONTEXT}\n`);
    await until(() => child?.read?.join("").includes(CONTEXT) === true, "Desktop asked about context");
    child?.say(WINDOW);
    await until(() => latest()?.contextTokens === WINDOW_TOKENS, "a snapshot after the turn was shown again");
    // The daemon charges a task only while its turn is open: closed here, the question's wait would go unbilled.
    expect(latest()).toMatchObject({ isTurnOpen: true, questions: 1, results: 1, tokens: FIRST_TOKENS });
    host.send(`${desktopReplyLine("ask", "allow")}\n`);
    await until(() => latest()?.questions === 0, "Desktop answered");
    child?.say(NEXT);
    await until(() => latest()?.tokens === BOTH_TOKENS, "the question's own turn ended");
    expect(latest()).toMatchObject({ isTurnOpen: false, results: 2 });
    expect(await finish()).toBe(0);
  });
});

test("the meter opens on input or first child activity and closes even without usage", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    const { host } = scene;
    await until(() => latest()?.isTurnOpen === false, "initially idle");
    const [child] = host.started;
    expect(latest()?.isMetered).toBe(true);
    host.send(`${INITIALIZE}\n${BRIEF}\n`);
    await until(() => latest()?.isTurnOpen === true, "Desktop sent a user line");
    child?.say(RESULT);
    await until(() => latest()?.isTurnOpen === false, "native result");
    expect(latest()?.tokens).toBe(FIRST_TOKENS);
    expect(latest()).not.toHaveProperty("costUsd");
    child?.say('{"type":"assistant"}');
    await until(() => latest()?.isTurnOpen === true, "child began a turn");
    child?.say('{"type":"result","subtype":"error_during_execution"}');
    await until(() => latest()?.isTurnOpen === false, "turn without a usage record");
    child?.say(NEXT);
    await until(() => latest()?.tokens === BOTH_TOKENS, "the next reliable reading");
    expect(latest()).not.toHaveProperty("costUsd");
    expect(await finish()).toBe(0);
  });
});

test("an unknown program cannot present a native usage record as spend", async () => {
  const executable = "/bin/other";
  const pipeSpawn = switchPlan(executable, PLAIN_ARGS, { modelSwitches: [] });
  await inScene({ pipeSpawn, fleetMeter: ACCEPTED }, async (scene) => {
    const { daemon, host } = scene;
    const { finish, latest } = launch(scene, cliArgv(daemon.root, executable, PLAIN_ARGS));
    await until(() => latest()?.isMetered === false, "unknown program");
    const [child] = host.started;
    host.send(`${INITIALIZE}\n${CONTEXT}\n`);
    await until(() => child?.read?.join("").includes(CONTEXT) === true, "Desktop requested the window");
    child?.say(WINDOW);
    child?.say(RESULT.replace('"type":"result"', '"type":"result","seatd_context_tokens":123'));
    child?.say(NEXT);
    child?.say(ASK);
    await until(() => latest()?.questions === 1, "unknown program can still ask");
    expect(latest()).not.toHaveProperty("contextTokens");
    expect(latest()).not.toHaveProperty("tokens");
    expect(latest()).not.toHaveProperty("costUsd");
    expect(await finish()).toBe(0);
  });
});

test("a daemon without fleet sees no meter even when a child asks and completes a turn", async () => {
  await inScene({}, async (scene) => {
    const { daemon, host } = scene;
    const { finish, seen } = launch(scene);
    await until(() => daemon.reports().length > 0, "started");
    const [child] = host.started;
    child?.say(ASK);
    child?.say(RESULT);
    await until(() => seen().includes(RESULT), "the result reached Desktop");
    expect(await finish()).toBe(0);
    expect(daemon.sent("fleetMeter")).toEqual([]);
  });
});

test("what a bridge says for seatd alone is read and never shown to Desktop", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest, seen } = launch(scene);
    await until(() => latest()?.results === 0, "registered");
    const [child] = scene.host.started;
    const told = '{"type":"system","subtype":"seatd_told","seatd_settings":{"model":"other"}}';
    const quoted = '{"type":"assistant","message":{"content":[{"type":"text","text":"\\"seatd_told\\""}]}}';
    child?.say(told);
    child?.say(quoted);
    child?.say(RESULT);
    await until(() => seen().includes(RESULT), "the result reached Desktop");
    expect(seen()).toContain(quoted);
    expect(seen()).not.toContain(told);
    expect(await finish()).toBe(0);
  });
});
