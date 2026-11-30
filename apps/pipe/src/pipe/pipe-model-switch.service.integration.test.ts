import { expect, test } from "bun:test";
import { inScene, PROGRAM, SCOPE, until, WRAPPER } from "./_pipe-scene.ts";
import {
  cliArgv,
  replayedLinesMatch,
  switchPlan,
  TRANSLATOR,
  TRANSLATOR_ARGS,
  wireHost,
} from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";
import { PEER_SOCKET_ON } from "./pipe-translator-args.policy.ts";

/*
 * A Desktop session that switches its model while it runs (32-pipe-seats.md section 2.1): Claude to Gemini and back,
 * a fresh session whose id comes from its live session record, a session that started already on Gemini, a return
 * left to the running program when plain Claude's session id exists nowhere, and a seat that started on Gemini and
 * has no session yet, which returns to a fresh plain Claude.
 */

const SESSION_ID = "cfb182dd-0000-4000-8000-000000000001";
const PLAIN_ARGS = [
  "--input-format",
  "stream-json",
  "--model",
  "claude-sonnet-4-6",
  `--resume=${SESSION_ID}`,
];
const FRESH_ARGS = ["--input-format", "stream-json", "--model=claude-dseek--flash[1m]"];
const TRANSLATOR_MODEL = "claude-antigravity--gem-4-neon";
const OTHER_TRANSLATOR_MODEL = "claude-antigravity--gem-4-argon";
const PLAIN_MODEL = "claude-sonnet-4-6";
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const SET_TRANSLATOR = `{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"${TRANSLATOR_MODEL}"}}`;
const SET_OTHER_TRANSLATOR = `{"type":"control_request","request_id":"r3","request":{"subtype":"set_model","model":"${OTHER_TRANSLATOR_MODEL}"}}`;
const SET_PLAIN = `{"type":"control_request","request_id":"r2","request":{"subtype":"set_model","model":"${PLAIN_MODEL}"}}`;
const AFTER = '{"type":"user","message":{"role":"user","content":"still here"}}';
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const EXPECTED_TRANSLATOR_ARGV = [
  ...WRAPPER,
  TRANSLATOR,
  ...TRANSLATOR_ARGS,
  PEER_SOCKET_ON,
  `--stands-in-for=${PROGRAM}`,
  "--input-format",
  "stream-json",
  "--model",
  TRANSLATOR_MODEL,
  `--resume=${SESSION_ID}`,
] as const;
const EXPECTED_PLAIN_ARGV = [
  ...WRAPPER,
  PROGRAM,
  "--input-format",
  "stream-json",
  "--model",
  PLAIN_MODEL,
  `--resume=${SESSION_ID}`,
] as const;

test("swaps the program under the same seat, keeps the conversation, and swaps back", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");

    host.send(`${SET_TRANSLATOR}\n${AFTER}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    const [, translator] = host.started;
    expect(translator?.argv).toEqual([...EXPECTED_TRANSLATOR_ARGV]);
    await until(
      () => replayedLinesMatch(translator?.read?.join("") ?? "", INITIALIZE, [SET_TRANSLATOR, AFTER]),
      "translator input",
    );
    await until(
      () => daemon.reports().some((event) => event.kind === "replaced" && event.pid === translator?.pid),
      "replacement reported",
    );

    host.send(`${SET_PLAIN}\n${AFTER}\n`);
    await until(() => host.started.length === THIRD_LAUNCH, "the plain program started again");
    const [, , plain] = host.started;
    expect(plain?.argv).toEqual([...EXPECTED_PLAIN_ARGV]);
    await until(
      () => replayedLinesMatch(plain?.read?.join("") ?? "", INITIALIZE, [SET_PLAIN, AFTER]),
      "plain input",
    );
    expect(daemon.reports().filter((event) => event.kind === "replacing")).toHaveLength(SECOND_LAUNCH);
    expect(daemon.reports().filter((event) => event.kind === "replaced")).toHaveLength(SECOND_LAUNCH);

    plain?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
    expect(daemon.reports().at(-1)).toMatchObject({ kind: "exited", code: 0 });
  });
});

test("learns the session id from the live session record on a fresh launch with no --resume", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, FRESH_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, FRESH_ARGS), deps);
    await until(() => host.started.length === 1, "the fresh program started");
    const [first] = host.started;
    if (first !== undefined) {
      host.setSessionId(first.pid, SESSION_ID);
    }
    await until(() => daemon.reports().length === 1, "the start report");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started with --resume");
    const [, translator] = host.started;
    expect(translator?.argv).toEqual([
      ...WRAPPER,
      TRANSLATOR,
      ...TRANSLATOR_ARGS,
      PEER_SOCKET_ON,
      `--stands-in-for=${PROGRAM}`,
      "--input-format",
      "stream-json",
      `--model=${TRANSLATOR_MODEL}`,
      `--resume=${SESSION_ID}`,
    ]);

    host.send(`${SET_PLAIN}\n`);
    await until(() => host.started.length === THIRD_LAUNCH, "returned to plain program");
    const [, , plain] = host.started;
    expect(plain?.argv).toEqual([
      ...WRAPPER,
      PROGRAM,
      "--input-format",
      "stream-json",
      `--model=${PLAIN_MODEL}`,
      `--resume=${SESSION_ID}`,
    ]);
    plain?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a launch started on the translator keeps Gemini switches in-process and swaps back to plain", async () => {
  const startArgs = [
    `--stands-in-for=${PROGRAM}`,
    "--input-format",
    "stream-json",
    `--model=${TRANSLATOR_MODEL}`,
  ];
  await inScene({ pipeSpawn: switchPlan(TRANSLATOR, startArgs) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, TRANSLATOR, startArgs), deps);
    await until(() => host.started.length === 1, "the translator started first");
    const [first] = host.started;
    if (first !== undefined) {
      host.setSessionId(first.pid, SESSION_ID);
    }
    await until(() => daemon.reports().length === 1, "the start report");

    // Switching between two Gemini models does NOT swap processes.
    host.send(`${SET_OTHER_TRANSLATOR}\n`);
    await until(
      () => first?.read?.join("") === `${INITIALIZE}\n${SET_OTHER_TRANSLATOR}\n`,
      "second Gemini model went directly to the running translator",
    );
    expect(host.started).toHaveLength(1);

    // Switching to Claude swaps cleanly back to the original program from --stands-in-for.
    host.send(`${SET_PLAIN}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "swapped back to plain program");
    const [, plain] = host.started;
    expect(plain?.argv).toEqual([
      ...WRAPPER,
      PROGRAM,
      "--input-format",
      "stream-json",
      `--model=${PLAIN_MODEL}`,
      `--resume=${SESSION_ID}`,
    ]);
    plain?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("starts the translator directly when launched on plain claude with a translator --model, and swaps back", async () => {
  const directGeminiArgs = ["--input-format", "stream-json", `--model=${TRANSLATOR_MODEL}`];
  await inScene({ pipeSpawn: switchPlan(PROGRAM, directGeminiArgs) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, directGeminiArgs), deps);
    await until(() => host.started.length === 1, "started directly on translator");
    const [first] = host.started;
    expect(first?.argv).toEqual([
      ...WRAPPER,
      TRANSLATOR,
      ...TRANSLATOR_ARGS,
      PEER_SOCKET_ON,
      `--stands-in-for=${PROGRAM}`,
      ...directGeminiArgs,
    ]);
    if (first !== undefined) {
      host.setSessionId(first.pid, SESSION_ID);
    }
    await until(() => daemon.reports().length === 1, "start reported");

    host.send(`${SET_PLAIN}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "swapped to plain claude");
    const [, plain] = host.started;
    expect(plain?.argv).toEqual([
      ...WRAPPER,
      PROGRAM,
      "--input-format",
      "stream-json",
      `--model=${PLAIN_MODEL}`,
      `--resume=${SESSION_ID}`,
    ]);
    plain?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("swaps a seat that started on the translator and has no session yet to a fresh plain claude", async () => {
  const directGeminiArgs = ["--input-format", "stream-json", `--model=${TRANSLATOR_MODEL}`];
  await inScene(
    { pipeSpawn: switchPlan(PROGRAM, directGeminiArgs) },
    async ({ daemon, host, deps, lines }) => {
      wireHost(host);
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, directGeminiArgs), deps);
      await until(
        () => host.started.length === 1 && daemon.reports().length === 1,
        "started on the translator",
      );
      host.send(`${SET_PLAIN}\n${AFTER}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "swapped to plain claude");
      const [, plain] = host.started;
      expect(plain?.argv).toEqual([
        ...WRAPPER,
        PROGRAM,
        "--input-format",
        "stream-json",
        `--model=${PLAIN_MODEL}`,
      ]);
      await until(
        () => replayedLinesMatch(plain?.read?.join("") ?? "", INITIALIZE, [SET_PLAIN, AFTER]),
        "plain input",
      );
      expect(lines.some((line) => line.includes("left to the running program"))).toBe(false);
      plain?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
  );
});

test("leaves a return line to the translator when no session id is in argv or record, and says so once", async () => {
  const bareArgs = ["--input-format", "stream-json"];
  await inScene({ pipeSpawn: switchPlan(PROGRAM, bareArgs) }, async ({ daemon, host, deps, lines }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n${SET_TRANSLATOR}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, bareArgs), deps);
    await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
    host.send(`${SET_PLAIN}\n`);
    await until(() => lines.some((line) => line.includes("left to the running program")), "the reason said");
    const [, translator] = host.started;
    await until(
      () => translator?.read?.join("").endsWith(`${SET_PLAIN}\n`) === true,
      "the line stayed with the translator",
    );
    expect(host.started).toHaveLength(SECOND_LAUNCH);
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("escalates to SIGKILL when an outgoing program ignores SIGTERM during a model swap", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    host.onStart((process) => {
      process.moveTo(SCOPE);
    });
    host.onSignal((process, signal) => {
      if (signal === "SIGKILL") {
        process.end({ code: undefined, signal: "SIGKILL" });
      }
    });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started[0]?.signals.includes("SIGTERM") === true, "SIGTERM sent first");
    expect(host.started[0]?.signals).toEqual(["SIGTERM"]);

    host.passDeadline();
    await until(() => host.started.length === SECOND_LAUNCH, "translator started after SIGKILL escalation");
    const [first, translator] = host.started;
    expect(first?.signals).toEqual(["SIGTERM", "SIGKILL"]);

    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
