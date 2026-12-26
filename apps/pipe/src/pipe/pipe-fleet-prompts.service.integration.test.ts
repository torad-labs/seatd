import { expect, test } from "bun:test";
import {
  answerDrain,
  answerInitialize,
  BRIEF,
  clearFramesOf,
  freshIdOf,
  GEMINI,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  PERMISSION_ASK,
  typed,
} from "./_pipe-clear-scene.ts";
import type { FakeProcess } from "./_pipe-host.ts";
import { identity, launch, PLAN } from "./_pipe-meter-scene.ts";
import { askUserQuestionLine, createScene, desktopReplyLine } from "./_pipe-question-scene.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { cliArgv, switchPlan } from "./_pipe-switch-scene.ts";
import { INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";

const ACCEPTED = { ok: true, result: { ok: true } };
const ASK = askUserQuestionLine({
  requestId: "q",
  toolUseId: "tool",
  questions: [{ question: "private question" }],
});
const APPROVAL = PERMISSION_ASK.replace('"input":{}', '"input":{"command":"private command"}');
const RESULT = '{"type":"result","subtype":"success"}';
const STEP = 100;
const CLEAR_FRAMES = 4;

test("a permission reusing a question id is never answerable as a question", async () => {
  const { tracker, toChild, toDesktop } = createScene();
  tracker.onChildLine(ASK);
  tracker.onChildLine(APPROVAL.replace("ask-1", "q"));
  const answer = await tracker.answer({
    id: "answer",
    kind: "answerQuestion",
    answers: { example: "reply" },
  });
  expect(answer).toMatchObject({ ok: false, errorKind: "not-pending" });
  expect(toChild).toEqual([]);
  expect(toDesktop).toEqual([]);
  expect(tracker.tryInterceptStdin(desktopReplyLine("q", "deny"))).toBe(false);
});

function askForPermission(child: FakeProcess | undefined): void {
  // Only the well-formed prompt counts, even if it is repeated.
  child?.say(APPROVAL.replace("can_use_tool", "mcp_message").replace("ask-1", "mcp"));
  child?.say(APPROVAL.replace('"Bash"', '""').replace("ask-1", "invalid"));
  child?.say(APPROVAL);
  child?.say(APPROVAL);
}

test("what a subagent asks past the turn's result keeps no turn open, so the next one is its own", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { host } = scene;
    const { finish, latest } = launch(scene);
    await until(() => latest()?.results === 0, "registered");
    const [child] = host.started;
    const agents = APPROVAL.replace('"tool_name"', '"agent_id":"a1","tool_name"');
    host.send(`${INITIALIZE}\n${BRIEF}\n`);
    await until(() => latest()?.isTurnOpen === true, "the first turn");
    child?.say(agents);
    await until(() => latest()?.approvals === 1, "the subagent asks");
    child?.say(RESULT);
    await until(() => latest()?.results === 1, "the first turn ended");
    expect(latest()).toMatchObject({ isTurnOpen: false, approvals: 1 });
    child?.say(agents.replace("ask-1", "ask-2"));
    await until(() => latest()?.approvals === 2, "the subagent asks again, with no turn open");
    expect(latest()).toMatchObject({ isTurnOpen: false, results: 1 });
    host.send(`${desktopReplyLine("ask-1", "allow")}\n${desktopReplyLine("ask-2", "allow")}\n`);
    await until(() => latest()?.approvals === 0, "both answered");
    expect(latest()).toMatchObject({ isTurnOpen: false, results: 1 });
    host.send(`${BRIEF.replace("brief-1", "brief-2")}\n`);
    await until(() => latest()?.isTurnOpen === true, "the next turn");
    expect(await finish()).toBe(0);
  });
});

test("what is asked between turns keeps none open, and the turn that comes meanwhile leaves it asked", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { host } = scene;
    const { finish, latest } = launch(scene);
    await until(() => latest()?.results === 0, "registered");
    const [child] = host.started;
    host.send(`${INITIALIZE}\n`);
    child?.say(ASK.replace('"tool_name"', '"is_between_turns":true,"tool_name"'));
    await until(() => latest()?.questions === 1, "the question asked");
    expect(latest()).toMatchObject({ isTurnOpen: false });
    host.send(`${BRIEF}\n`);
    await until(() => latest()?.isTurnOpen === true, "a turn");
    child?.say(RESULT);
    await until(() => latest()?.results === 1, "the turn ended");
    expect(latest()).toMatchObject({ isTurnOpen: false, questions: 1 });
    host.send(`${desktopReplyLine("q", "allow")}\n`);
    await until(() => latest()?.questions === 0, "answered");
    expect(await finish()).toBe(0);
  });
});

test("overlapping prompts accrue one wait across adoption; the gap before the next group is free", async () => {
  const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS);
  const script = { pipeSpawn, fleetMeter: ACCEPTED };
  await inScene(script, async (scene) => {
    const { host, daemon } = scene;
    let now = 0;
    const argv = cliArgv(daemon.root, PROGRAM, PLAIN_ARGS);
    const { finish, latest, seen } = launch(scene, argv, (): number => now);
    host.send(`${INITIALIZE}\n`);
    await until(() => latest()?.approvals === 0, "registered");
    const [child] = host.started;
    askForPermission(child);
    await until(() => latest()?.approvals === 1 && seen().includes(APPROVAL), "one permission");
    const open = { ...identity(child?.pid), results: 0, isMetered: false, isTurnOpen: true };
    expect(latest()).toEqual({ ...open, questions: 0, approvals: 1 });
    now += STEP;
    child?.say(ASK);
    await until(() => latest()?.questions === 1, "a question too");
    expect(latest()).toMatchObject({ approvals: 1, humanWaitMs: STEP });
    now += STEP;
    daemon.restart(script);
    await until(() => latest()?.humanWaitMs === now, "the open interval survives adoption");
    expect(latest()).toMatchObject({ questions: 1, approvals: 1 });
    host.send(`${desktopReplyLine("ask-1", "deny")}\n`);
    await until(() => latest()?.approvals === 0, "Desktop denied the permission");
    expect(latest()?.questions).toBe(1);
    now += STEP;
    child?.say('{"type":"control_cancel_request","request_id":"q"}');
    await until(() => latest()?.questions === 0, "question cancelled");
    expect(latest()?.humanWaitMs).toBe(now);
    const firstWait = now;
    const idleMs = STEP;
    now += idleMs;
    child?.say(APPROVAL.replace("ask-1", "ask-2"));
    child?.say(APPROVAL.replace("ask-1", "ask-3"));
    await until(() => latest()?.approvals === 2, "two permissions");
    expect(latest()?.humanWaitMs).toBe(firstWait);
    now += STEP;
    child?.say('{"type":"control_cancel_request","request_id":"ask-2"}');
    await until(() => latest()?.approvals === 1, "only one permission withdrawn");
    now += STEP;
    child?.say(RESULT);
    await until(() => latest()?.results === 1, "turn ended");
    expect(latest()).toMatchObject({ questions: 0, approvals: 0, humanWaitMs: now - idleMs });
    expect(JSON.stringify(daemon.sent("fleetMeter"))).not.toContain("private");
    expect(child?.read?.join("")).toBe(`${INITIALIZE}\n${desktopReplyLine("ask-1", "deny")}\n`);
    expect(await finish()).toBe(0);
  });
});

test("a replacement closes both kinds of wait without losing elapsed time or counting a synthetic result", async () => {
  const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS);
  await inScene({ pipeSpawn, fleetMeter: ACCEPTED }, async (scene) => {
    const { host, daemon } = scene;
    let now = 0;
    const { finish, latest } = launch(scene, cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), (): number => now);
    host.send(`${INITIALIZE}\n`);
    await until(() => latest()?.approvals === 0, "registered");
    const [first] = host.started;
    first?.say(APPROVAL);
    first?.say(ASK);
    await until(() => latest()?.approvals === 1 && latest()?.questions === 1, "both prompts");
    now += STEP;
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === 2 && latest()?.pid === host.started[1]?.pid, "replaced");
    expect(latest()).toMatchObject({ questions: 0, approvals: 0, humanWaitMs: STEP, results: 0 });
    now += STEP;
    host.started[1]?.say(
      '{"type":"result","seatd_usage_source":"acp-prompt","uuid":"7af1e345-3eb0-4a58-b508-a53521575e50","usage":{"input_tokens":10,"output_tokens":3}}',
    );
    host.started[1]?.say(APPROVAL);
    await until(() => latest()?.approvals === 1, "the new program can reuse a request id");
    expect(latest()?.humanWaitMs).toBe(STEP);
    expect(latest()).not.toHaveProperty("tokens");
    expect(await finish()).toBe(0);
  });
});

test("a result settles one admission, then a withdrawal closes the queued one without a second result", async () => {
  await inScene({ fleetMeter: ACCEPTED }, async (scene) => {
    const { host } = scene;
    const { finish, latest } = launch(scene);
    const first = '{"type":"user","uuid":"first","message":{"role":"user","content":"one"}}';
    const second = first.replace("first", "second");
    host.send(`${INITIALIZE}\n${first}\n${second}\n`);
    await until(() => host.started[0]?.read?.join("").includes(second) === true, "both admissions");
    const [child] = host.started;
    child?.say('{"type":"result","user_message_uuid":"first"}');
    await until(() => latest()?.results === 1, "first settled");
    expect(latest()?.isTurnOpen).toBe(true);
    const withdraw =
      '{"type":"control_request","request_id":"w","request":{"subtype":"cancel_async_message","message_uuid":"second"}}';
    host.send(`${withdraw}\n`);
    await until(() => child?.read?.join("").includes(withdraw) === true, "withdrawal forwarded");
    expect(latest()?.isTurnOpen).toBe(true);
    child?.say(
      '{"type":"control_response","response":{"request_id":"w","subtype":"success","response":{"cancelled":true}}}',
    );
    await until(() => latest()?.isTurnOpen === false, "withdrawal acknowledged");
    expect(latest()?.results).toBe(1);
    expect(await finish()).toBe(0);
  });
});

test("an unrelated cancellation cannot close an outstanding admission before its own withdrawal reply", async () => {
  await inScene({ pipeSpawn: PLAN, fleetMeter: ACCEPTED }, async (scene) => {
    const { finish, latest } = launch(scene);
    const turn = '{"type":"user","uuid":"pending","message":{"role":"user","content":"hello"}}';
    const withdraw =
      '{"type":"control_request","request_id":"w","request":{"subtype":"cancel_async_message","message_uuid":"pending"}}';
    const context = '{"type":"control_request","request_id":"c","request":{"subtype":"get_context_usage"}}';
    scene.host.send(`${INITIALIZE}\n${turn}\n${withdraw}\n${context}\n`);
    await until(
      () => scene.host.started[0]?.read?.join("").includes(context) === true && latest()?.isTurnOpen === true,
      "pending",
    );
    const [child] = scene.host.started;
    const answer =
      '{"type":"control_response","response":{"request_id":"w","subtype":"success","response":{"cancelled":true,"message_uuid":"pending"}}}';
    child?.say(answer.replace('"w"', '"stale"'));
    child?.say(
      '{"type":"control_response","response":{"request_id":"c","subtype":"success","response":{"totalTokens":1}}}',
    );
    await until(() => latest()?.contextTokens === 1, "observed through the unrelated reply");
    expect(latest()?.isTurnOpen).toBe(true);
    child?.say(answer);
    await until(() => latest()?.isTurnOpen === false, "withdrawal confirmed");
    expect(latest()?.results).toBe(0);
    expect(await finish()).toBe(0);
  });
});

test("a typed clear allows permission replies during drain and only meters the real turn result", async () => {
  const args = launchArgsOn(GEMINI);
  const pipeSpawn = switchPlan(PROGRAM, args, undefined, { pipeUsage: "turn" });
  await inScene({ pipeSpawn, fleetMeter: ACCEPTED }, async (scene) => {
    const { host, daemon } = scene;
    let now = 0;
    const { finish, latest, seen } = launch(scene, cliArgv(daemon.root, PROGRAM, args), (): number => now);
    host.send(`${INITIALIZE}\n${BRIEF}\n`);
    await until(() => inputOf(host.started[0]).includes(BRIEF), "translator admitted the brief");
    const [first] = host.started;
    first?.say(initOf(OLD_ID, GEMINI));
    first?.say(APPROVAL);
    await until(() => latest()?.approvals === 1, "permission pending");
    now += STEP;
    const deny = desktopReplyLine("ask-1", "deny");
    host.send(`${typed("/clear", '"priority":"next",')}\n${deny}\n`);
    await until(() => inputOf(first).includes(deny) && latest()?.approvals === 0, "replied during drain");
    expect(latest()).toMatchObject({ humanWaitMs: STEP, isTurnOpen: true, isMetered: false });
    first?.say(RESULT);
    await answerDrain(first);
    await until(() => inputOf(host.started[1]).length > 0, "fresh translator received initialize");
    const [, fresh] = host.started;
    fresh?.say(initOf(freshIdOf(fresh) ?? "", GEMINI));
    answerInitialize(fresh);
    await until(
      () => clearFramesOf(seen()).length === CLEAR_FRAMES && latest()?.pid === fresh?.pid,
      "clear paid",
    );
    expect(latest()).toMatchObject({ results: 1, humanWaitMs: STEP, approvals: 0, isTurnOpen: false });
    expect(await finish()).toBe(0);
  });
});
