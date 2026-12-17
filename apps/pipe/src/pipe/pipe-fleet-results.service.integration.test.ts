import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  ROSTER_RESULT,
  updateEnvelope,
} from "../acp/_acp-fake.ts";
import { createFakeWakeupWatch } from "../acp/_acp-fake-stores.ts";
import { linesRead, waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { runAcpSession } from "../acp/acp-session.service.ts";
import { answerDrain, PERMISSION_ASK } from "./_pipe-clear-scene.ts";
import {
  ACCEPTED,
  ASK,
  BOTH_TOKENS,
  FIRST_TOKENS,
  launch,
  NEXT,
  PLAN,
  RESULT,
  reading,
} from "./_pipe-meter-scene.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan } from "./_pipe-switch-scene.ts";
import { BRIEF, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";

const IDLE_MS = 25;
const WAIT_MS = 100;

test("an unsolicited ACP turn without a fresh reading cannot bill a directly launched prompt twice", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return {
        kind: "result",
        result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } },
      };
    }
    return { kind: "result", result: {} };
  });
  const transcript = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    unsolicitedIdleMs: IDLE_MS,
    wakeupWatch: transcript.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(
    { ...harness.deps, replySettleMs: IDLE_MS, uuid: (): string => crypto.randomUUID() },
    stdin.iterable,
  );
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "first", message: { role: "user", content: "hello" } });
  const results = (): readonly JsonRecord[] => harness.emitted.filter((line) => line.type === "result");
  await waitUntil(() => results().length === 1 && harness.records.at(-1)?.isBusy === false);
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Scheduled reply." },
    }),
  );
  // agy's transcript then says it went on by itself, and its reply ends that turn.
  await linesRead();
  transcript.emit({
    kind: "planner",
    thinking: "",
    content: "Scheduled reply.",
    toolCalls: [],
    usage: undefined,
  });
  await waitUntil(() => results().length === 2);
  stdin.end();
  await running;
  expect(results()[0]?.uuid).not.toBe(results()[1]?.uuid);
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    await until(() => latest()?.results === 0, "direct launch");
    const [child] = scene.host.started;
    for (const result of results()) {
      child?.say(JSON.stringify(result));
    }
    await until(() => latest()?.results === 2, "two distinct turns");
    const promptTokens = 12;
    expect(latest()?.tokens).toBe(promptTokens);
    expect(latest()).not.toHaveProperty("contextTokens");
    expect(await finish()).toBe(0);
  });
});

test("a replay, a nested result and a duplicate cannot settle an admission or its question", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { host } = scene;
    let now = 0;
    const { finish, latest, seen } = launch(scene, undefined, (): number => now);
    await until(() => latest()?.results === 0, "registered");
    const [child] = host.started;
    child?.say(RESULT);
    await until(() => latest()?.results === 1, "baseline");
    host.send(`${INITIALIZE}\n${BRIEF}\n`);
    await until(() => latest()?.isTurnOpen === true, "new admission");
    child?.say(ASK);
    await until(() => latest()?.questions === 1, "waiting for an answer");
    now = WAIT_MS;
    const duplicate = RESULT.replace("271fd683", "271FD683");
    child?.say(duplicate);
    child?.say(NEXT.replace('{"type"', '{"isReplay":true,"type"'));
    child?.say(NEXT.replace('"type":"result"', '"type":"result","parent_tool_use_id":"sub"'));
    const barrier = ASK.replace('"ask"', '"another"');
    child?.say(barrier);
    await until(() => seen().includes(barrier) && latest()?.humanWaitMs === WAIT_MS, "processed all frames");
    expect(latest()).toMatchObject({ results: 1, isTurnOpen: true, questions: 2, tokens: FIRST_TOKENS });
    now += WAIT_MS;
    child?.say(NEXT);
    await until(() => latest()?.tokens === BOTH_TOKENS, "actual turn");
    expect(latest()).toMatchObject({
      results: 2,
      isTurnOpen: false,
      questions: 0,
      humanWaitMs: now,
      costUsd: 1,
    });
    expect(await finish()).toBe(0);
  });
});

test("unmetered workers ignore replayed, nested and duplicate results without losing live decisions", async () => {
  const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS, { modelSwitches: [] });
  await inScene({ pipeSpawn, fleetMeter: ACCEPTED }, async (scene) => {
    const { host, daemon } = scene;
    const { finish, latest, seen } = launch(scene, cliArgv(daemon.root, PROGRAM, PLAIN_ARGS));
    host.send(`${INITIALIZE}\n`);
    await until(() => latest()?.isMetered === false, "unmetered");
    const [child] = host.started;
    child?.say(RESULT);
    await until(() => latest()?.results === 1, "first turn");
    child?.say(ASK);
    child?.say(PERMISSION_ASK);
    await until(() => latest()?.approvals === 1 && latest()?.questions === 1, "both decisions");
    child?.say(RESULT);
    child?.say(NEXT.replace('{"type"', '{"isReplay":true,"type"'));
    child?.say(NEXT.replace('"type":"result"', '"type":"result","parent_tool_use_id":"nested"'));
    const barrier = PERMISSION_ASK.replace("ask-1", "second");
    child?.say(barrier);
    await until(
      () => seen().includes(barrier) && (latest()?.approvals === 2 || latest()?.results !== 1),
      "results processed",
    );
    expect(latest()).toMatchObject({ results: 1, isTurnOpen: true, questions: 1, approvals: 2 });
    child?.say(NEXT);
    await until(() => latest()?.questions === 0, "actual turn ended");
    expect(latest()).toMatchObject({ results: 2, isTurnOpen: false, approvals: 0 });
    expect(latest()).not.toHaveProperty("tokens");
    expect(latest()).not.toHaveProperty("costUsd");
    expect(await finish()).toBe(0);
  });
});

test("even a nonbillable result settles once and owns its UUID before later copies supply usage", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    const { host } = scene;
    await until(() => latest()?.results === 0, "registered");
    const [child] = host.started;
    child?.say('{"type":"assistant"}');
    await until(() => latest()?.isTurnOpen === true, "active");
    child?.say(
      '{"type":"result","uuid":"271fd683-d1cd-4f1a-aecf-c8526ab09319","subtype":"error_during_execution"}',
    );
    await until(() => latest()?.results === 1, "nonbillable result");
    expect(latest()?.isTurnOpen).toBe(false);
    child?.say('{"type":"assistant"}');
    child?.say(RESULT);
    child?.say(NEXT);
    await until(() => latest()?.results === 2, "new result");
    expect(latest()).toMatchObject({ tokens: 3, isTurnOpen: false });
    expect(latest()).not.toHaveProperty("costUsd");
    expect(await finish()).toBe(0);
  });
});

test("a directly launched bridge's context is not a native turn or a dollar baseline", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    await until(() => latest()?.results === 0, "registered without a model switch");
    const [child] = scene.host.started;
    child?.say(RESULT.replace('"type":"result"', '"type":"result","seatd_context_tokens":118'));
    child?.say(NEXT);
    await until(() => latest()?.results === 2, "both results");
    expect(latest()).toMatchObject({ tokens: 3, contextTokens: 118 });
    expect(latest()).not.toHaveProperty("costUsd");
    expect(await finish()).toBe(0);
  });
});

test("a nested result is not another turn's spend and a broken cache counter is not zero", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    await until(() => latest()?.isMetered === true, "native meter");
    const [child] = scene.host.started;
    child?.say(RESULT.replace('"type":"result"', '"type":"result","parent_tool_use_id":"sub"'));
    child?.say(NEXT.replace('"input_tokens":1', '"input_tokens":1,"cache_read_input_tokens":null'));
    child?.say(ASK);
    await until(() => latest()?.questions === 1, "invalid readings processed");
    expect(latest()).not.toHaveProperty("tokens");
    expect(latest()).not.toHaveProperty("costUsd");
    expect(await finish()).toBe(0);
  });
});

test("cost is cumulative only across adjacent reliable results from the same session", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    const { host } = scene;
    await until(() => latest()?.isMetered === true, "native meter");
    const [child] = host.started;
    child?.say(RESULT);
    child?.say(NEXT);
    child?.say(RESULT.replace(":41,", ":401,"));
    // The duplicate invalidated the original baseline. Only the second session's 51 -> 52 adds spend.
    child?.say(reading({ session: "same", total: 50 }));
    child?.say(reading({ session: "other", total: 51 }));
    child?.say(reading({ session: "other", total: 52 }));
    child?.say(reading({ session: "", total: 53 }));
    child?.say(reading({ session: "other", total: 54 }));
    child?.say(reading({ session: "other", total: null }));
    child?.say(reading({ session: "other", total: 56 }));
    child?.say(reading({ session: "other", total: 42 }));
    child?.say(ASK);
    await until(() => latest()?.questions === 1, "all readings processed");
    expect(latest()).toMatchObject({ costUsd: 2, tokens: 46 });
    expect(await finish()).toBe(0);
  });
});

test("switching back to native requires a new cost baseline even for the same session", async () => {
  const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS, undefined, { pipeUsage: "turn" });
  await inScene({ pipeSpawn, fleetMeter: ACCEPTED }, async (scene) => {
    const { daemon, host } = scene;
    host.send(`${INITIALIZE}\n`);
    const { finish, latest } = launch(scene, cliArgv(daemon.root, PROGRAM, PLAIN_ARGS));
    await until(() => latest()?.isMetered === true, "native");
    const [first] = host.started;
    first?.say(RESULT);
    first?.say(NEXT);
    await until(() => latest()?.costUsd === 1, "first proven delta");
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => latest()?.isMetered === false, "translator");
    await acceptSwitch(host.started.at(-1), "r1");
    const plain =
      '{"type":"control_request","request_id":"r2","request":{"subtype":"set_model","model":"claude-fable-5-2"}}';
    host.send(`${plain}\n`);
    await answerDrain(host.started.at(-1));
    await until(() => latest()?.isMetered === true, "returned to native");
    const child = host.started.at(-1);
    child?.say(reading({ session: "same", total: 100 }));
    child?.say(reading({ session: "same", total: 102 }));
    child?.say(ASK);
    await until(() => latest()?.questions === 1, "replacement produced new readings");
    expect(latest()).toMatchObject({ tokens: 28, costUsd: 3 });
    expect(await finish()).toBe(0);
  });
});
