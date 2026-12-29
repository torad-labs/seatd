import { expect, test } from "bun:test";
import { inScene, PROGRAM, SCOPE, until, WRAPPER } from "./_pipe-scene.ts";
import { SWITCHES } from "./_pipe-start-scene.ts";
import { cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * Integration test for multi-provider live model switching under one pipe seat: Claude -> Gemini (--agy) ->
 * Codex (--codex) -> Claude, preserving seat identity, containment wrapper, and `--resume` session id.
 */

const SESSION_ID = "sess-multi-1";
const LAUNCH_ARGS = ["--input-format", "stream-json", `--session-id=${SESSION_ID}`] as const;
const INITIALIZE = '{"type":"control_request","request_id":"req-0","request":{"subtype":"initialize"}}';
const SET_GEMINI =
  '{"type":"control_request","request_id":"req-1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const SET_CODEX =
  '{"type":"control_request","request_id":"req-2","request":{"subtype":"set_model","model":"claude-oai--6.2-sol"}}';
const SET_CLAUDE =
  '{"type":"control_request","request_id":"req-3","request":{"subtype":"set_model","model":"claude-opus-5-5"}}';
const SECOND_LAUNCH = 2;
const THIRD_LAUNCH = 3;
const FOURTH_LAUNCH = 4;

const DESKTOP_INIT = '{"request_id":"req-init","type":"control_request","request":{"subtype":"initialize"}}';
const DESKTOP_SET_FABLE =
  '{"request_id":"req-fable","type":"control_request","request":{"subtype":"set_model","model":"claude-fable-5-2"}}';
const GEMINI_LAUNCH_ARGS = [
  "--input-format",
  "stream-json",
  "--model=claude-antigravity--gem-4-neon[1m]",
] as const;

test("swaps cleanly across Claude -> Gemini (--agy) -> Codex (--codex) -> Claude under one seat", async () => {
  await inScene(
    { pipeSpawn: switchPlan(PROGRAM, LAUNCH_ARGS, { modelSwitches: SWITCHES }) },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, LAUNCH_ARGS), deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
      host.send(`${SET_GEMINI}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "swapped to Gemini");
      expect(host.started[1]?.argv).toContain("--agy");
      host.send(`${SET_CODEX}\n`);
      await until(() => host.started.length === THIRD_LAUNCH, "swapped to Codex");
      expect(host.started[2]?.argv).toContain("--codex");
      expect(host.started[2]?.argv).toContain(`--resume=${SESSION_ID}`);
      host.send(`${SET_CLAUDE}\n`);
      await until(() => host.started.length === FOURTH_LAUNCH, "swapped back to Claude");
      const [, , , fourth] = host.started;
      expect(fourth?.argv[WRAPPER.length]).toBe(PROGRAM);
      fourth?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
  );
});

test("uses --session-id instead of --resume when a fresh zero-turn Gemini session switches to plain Claude", async () => {
  await inScene(
    { pipeSpawn: switchPlan(PROGRAM, GEMINI_LAUNCH_ARGS, { modelSwitches: SWITCHES }) },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      host.setHasTranscript(SESSION_ID, false);
      host.send(`${DESKTOP_INIT}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, GEMINI_LAUNCH_ARGS), deps);
      await until(() => host.started.length === 1 && daemon.reports().length === 1, "started on acp");
      const [first] = host.started;
      if (first !== undefined) {
        host.setSessionId(first.pid, SESSION_ID);
      }
      host.send(`${DESKTOP_SET_FABLE}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "swapped fresh session to plain claude");
      const [, plain] = host.started;
      expect(host.releasedScopes).toEqual([SCOPE]);
      expect(plain?.argv).toEqual([
        ...WRAPPER,
        PROGRAM,
        "--input-format",
        "stream-json",
        "--model=claude-fable-5-2",
        `--session-id=${SESSION_ID}`,
      ]);
      plain?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
  );
});
