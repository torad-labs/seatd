import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import {
  buildInitializeLine,
  buildLaunchArgs,
  controlRequestLine,
  DESKTOP_SESSION,
  LAUNCH_ENV,
  mcpCallLine,
  mcpReplyLine,
  PLAIN_MODEL,
  requestIdInJson,
  SESSION_ID,
  switchedPlainArgsOf,
  TRANSLATOR_MODEL,
} from "./_pipe-launch-conformance-helpers.ts";
import { inScene, PROGRAM, SCOPE, SEAT, SEAT_TOKEN, until, WRAPPER } from "./_pipe-scene.ts";
import {
  cliArgv,
  replayedLinesMatch,
  switchPlan,
  TRANSLATOR,
  TRANSLATOR_ARGS,
  wireHost,
} from "./_pipe-switch-scene.ts";
import { parseProtocolContract } from "./pipe-protocol-corpus.policy.ts";
import { runPipe } from "./pipe-run.service.ts";
import { PEER_SOCKET_ON } from "./pipe-translator-args.policy.ts";

/*
 * Launch-contract conformance suite for `seatd-pipe` (22-desktop-launch-contract.md sections 2, 3, 4, 6):
 * - verifies all 42 `CLAUDE_LAUNCHER_CONTRACT` launch flags (`required_value` + `required_flag`), repeated
 *   `--add-dir`, `--managed-settings` sentinel, `--settings`, and unfamiliar future flags/env/initialize fields
 *   pass through untouched on startup and across a plain <-> translator `set_model` round-trip;
 * - verifies `ccd_session.start_session` interception enforces model/effort and reinserts the finalized reply
 *   into the child while passing neighboring and unfamiliar `mcp_message` calls straight through.
 */

const CONTRACT_PATH = "fixtures/desktop-cli-protocol/protocol-contract.json";
const EXPECTED_VALUE_FLAGS = 30;
const EXPECTED_BOOLEAN_FLAGS = 12;
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const INITIAL_MCP_CALLS = 3;

interface SwitchRoundTrip {
  readonly exitCode: number;
  readonly firstArgv: readonly string[];
  readonly firstInitialRead: readonly string[];
  readonly firstEnv: Readonly<Record<string, string>>;
  readonly translatorArgv: readonly string[];
  readonly translatorRead: string;
  readonly translatorEnv: Readonly<Record<string, string>>;
  readonly returnedArgv: readonly string[];
  readonly returnedRead: string;
  readonly returnedEnv: Readonly<Record<string, string>>;
}

async function runLaunchSwitchScenario(
  initialArgs: readonly string[],
  initLine: string,
): Promise<SwitchRoundTrip> {
  const setTranslator = controlRequestLine("sw-1", { subtype: "set_model", model: TRANSLATOR_MODEL });
  const setPlain = controlRequestLine("sw-2", { subtype: "set_model", model: PLAIN_MODEL });
  let result: SwitchRoundTrip | undefined;

  await inScene(
    { pipeSpawn: switchPlan(PROGRAM, initialArgs) },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, initialArgs), deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "initial start");
      const [first] = host.started;
      const firstInitialRead = [...(first?.read ?? [])];

      host.send(`${initLine}\n${setTranslator}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "switched to translator");
      const [, translator] = host.started;
      if (translator !== undefined) {
        host.setSessionId(translator.pid, SESSION_ID);
      }
      await until(
        () => replayedLinesMatch(translator?.read?.join("") ?? "", initLine, [setTranslator]),
        "translator input",
      );

      host.send(`${setPlain}\n`);
      await until(() => host.started.length === THIRD_LAUNCH, "switched back to plain");
      const [, , returned] = host.started;
      await until(
        () => replayedLinesMatch(returned?.read?.join("") ?? "", initLine, [setPlain]),
        "returned plain input",
      );
      host.close();
      returned?.end({ code: 0, signal: undefined });
      const exitCode = await running;
      result = {
        exitCode,
        firstArgv: first?.argv ?? [],
        firstInitialRead,
        firstEnv: first?.env ?? {},
        translatorArgv: translator?.argv ?? [],
        translatorRead: translator?.read?.join("") ?? "",
        translatorEnv: translator?.env ?? {},
        returnedArgv: returned?.argv ?? [],
        returnedRead: returned?.read?.join("") ?? "",
        returnedEnv: returned?.env ?? {},
      };
    },
    LAUNCH_ENV,
  );
  if (result === undefined) {
    throw new Error("Launch switch scenario did not complete");
  }
  return result;
}

const START_SESSION_CALL = mcpCallLine("mcp-intercept-1", "ccd_session", "start_session", {
  prompt: "hi",
  initiation: "user_asked",
  context: "fresh",
  model: TRANSLATOR_MODEL,
});

async function runStartSessionInterceptionScenario(): Promise<{
  readonly exitCode: number;
  readonly countBeforeInterceptReply: number;
  readonly isHeldBeforeVerify: boolean;
  readonly finalChildRead: string;
}> {
  let exitCode = -1;
  let countBeforeInterceptReply = 0;
  let isHeldBeforeVerify = false;
  let finalChildRead = "";
  await inScene({}, async ({ daemon, host, deps }) => {
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.onStart((proc) => proc.moveTo(SCOPE));
    const running = runPipe(
      ["--root", daemon.root, "--name", SEAT, "--", PROGRAM, "--input-format", "stream-json"],
      desktop.deps,
    );
    await until(() => daemon.reports().length === 1, "start reported");
    const [child] = host.started;
    child?.say(START_SESSION_CALL);
    child?.say(mcpCallLine("mcp-pass-1", "ccd_turn", "update_plan", {}));
    child?.say(mcpCallLine("mcp-pass-2", "ccd_future", "ping", {}));
    await until(() => desktop.seen().length === INITIAL_MCP_CALLS, "three mcp_message calls reached Desktop");

    host.send(`${mcpReplyLine("mcp-pass-1", "ok")}\n${mcpReplyLine("mcp-pass-2", "pong")}\n`);
    await until(
      () =>
        (child?.read?.join("") ?? "").includes('"request_id":"mcp-pass-1"') &&
        (child?.read?.join("") ?? "").includes('"request_id":"mcp-pass-2"'),
      "pass-through replies reached child",
    );
    countBeforeInterceptReply = desktop.seen().length;

    host.send(`${mcpReplyLine("mcp-intercept-1", 'Started session "Child" (session_id: local_child-1).')}\n`);
    await until(
      () => desktop.seen().some((line) => line.includes('"server_name":"ccd_session_mgmt"')),
      "start_session reply held for ccd_session_mgmt verification",
    );
    isHeldBeforeVerify = !(child?.read?.join("") ?? "").includes('"request_id":"mcp-intercept-1"');
    const mgmtId = requestIdInJson(
      desktop.seen().find((line) => line.includes('"server_name":"ccd_session_mgmt"')),
    );
    const verifiedSession = JSON.stringify({ sessionId: "local_child-1", model: TRANSLATOR_MODEL });
    host.send(`${mcpReplyLine(mgmtId, verifiedSession)}\n`);
    await until(
      () => (child?.read?.join("") ?? "").includes('"request_id":"mcp-intercept-1"'),
      "finalized start_session reply reinserted to child",
    );
    finalChildRead = child?.read?.join("") ?? "";
    host.close();
    child?.end({ code: 0, signal: undefined });
    exitCode = await running;
  });
  return { exitCode, countBeforeInterceptReply, isHeldBeforeVerify, finalChildRead };
}

test("preserves all mapped launch flags, unfamiliar flags, caller env, and initialize payload across switches", async () => {
  const contract = parseProtocolContract(await Bun.file(CONTRACT_PATH).json());
  const valueFlags = contract.launchValueFlags ?? [];
  const booleanFlags = contract.launchBooleanFlags ?? [];
  expect(valueFlags).toHaveLength(EXPECTED_VALUE_FLAGS);
  expect(booleanFlags).toHaveLength(EXPECTED_BOOLEAN_FLAGS);

  const initialArgs = buildLaunchArgs(valueFlags, booleanFlags);
  const initLine = buildInitializeLine(contract.initializeRequestFields);
  const setTranslator = controlRequestLine("sw-1", { subtype: "set_model", model: TRANSLATOR_MODEL });
  const setPlain = controlRequestLine("sw-2", { subtype: "set_model", model: PLAIN_MODEL });
  const outcome = await runLaunchSwitchScenario(initialArgs, initLine);

  expect(outcome.exitCode).toBe(0);
  expect(outcome.firstArgv).toEqual([...WRAPPER, PROGRAM, ...initialArgs]);
  expect(outcome.firstInitialRead).toEqual([]);
  expect(outcome.translatorArgv).toEqual([
    ...WRAPPER,
    TRANSLATOR,
    ...TRANSLATOR_ARGS,
    PEER_SOCKET_ON,
    `--stands-in-for=${PROGRAM}`,
    ...switchedPlainArgsOf(initialArgs, TRANSLATOR_MODEL),
  ]);
  expect(replayedLinesMatch(outcome.translatorRead, initLine, [setTranslator])).toBe(true);
  expect(outcome.returnedArgv).toEqual([
    ...WRAPPER,
    PROGRAM,
    ...switchedPlainArgsOf(initialArgs, PLAIN_MODEL),
  ]);
  expect(replayedLinesMatch(outcome.returnedRead, initLine, [setPlain])).toBe(true);

  for (const env of [outcome.firstEnv, outcome.translatorEnv, outcome.returnedEnv]) {
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe("claude-desktop-3p");
    expect(env.CLAUDE_CODE_FUTURE_ENV).toBe("1");
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:3096/door");
    expect(env.SEATD_SEAT_TOKEN).toBe(SEAT_TOKEN);
    expect(env.TORAD_SEAT_TOKEN).toBeUndefined();
  }
});

test("intercepts ccd_session.start_session model enforcement and reinserts finalized reply to child", async () => {
  const outcome = await runStartSessionInterceptionScenario();
  expect(outcome.exitCode).toBe(0);
  expect(outcome.countBeforeInterceptReply).toBe(INITIAL_MCP_CALLS);
  expect(outcome.isHeldBeforeVerify).toBe(true);
  expect(outcome.finalChildRead).toContain('"request_id":"mcp-intercept-1"');
});
