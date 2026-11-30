import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { Host } from "./_pipe-host.ts";
import { GROUP, inScene, PROGRAM, SCOPE, SEAT, SEAT_TOKEN, until, WRAPPER } from "./_pipe-scene.ts";
import { replayedLinesMatch } from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * Integration test for multi-provider live model switching under one pipe seat: Claude -> Gemini (--acp) ->
 * Codex (--codex) -> Claude, preserving seat identity, containment wrapper, and `--resume` session id.
 */

const TRANSLATOR = "/usr/local/bin/seatd-pipe";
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

function multiSwitchPlanFor(args: readonly string[] = LAUNCH_ARGS): JsonValue {
  return {
    ok: true,
    result: {
      seat: SEAT,
      token: SEAT_TOKEN,
      argv: [...WRAPPER, PROGRAM, ...args],
      env: Object.fromEntries([
        ["SEATD_SEAT", SEAT],
        ["SEATD_SEAT_TOKEN", SEAT_TOKEN],
      ]),
      scope: SCOPE,
      modelSwitches: [
        {
          prefix: "claude-antigravity--",
          translator: TRANSLATOR,
          translatorArgs: ["--acp"],
          standInFlag: "--stands-in-for",
        },
        {
          prefix: "claude-oai--",
          translator: TRANSLATOR,
          translatorArgs: ["--codex"],
          standInFlag: "--stands-in-for",
        },
      ],
    },
  };
}

function wireHost(host: Host): void {
  host.onStart((started) => {
    started.moveTo(SCOPE);
  });
  host.onSignal((started, signal) => {
    if (signal === "SIGTERM") {
      started.end({ code: undefined, signal: "SIGTERM" });
    }
  });
}

test("swaps cleanly across Claude -> Gemini (--acp) -> Codex (--codex) -> Claude under one seat", async () => {
  await inScene({ pipeSpawn: multiSwitchPlanFor() }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(
      ["--root", daemon.root, "--name", SEAT, "--group", GROUP, "--", PROGRAM, ...LAUNCH_ARGS],
      deps,
    );
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.send(`${SET_GEMINI}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "swapped to Gemini");
    expect(host.started[1]?.argv).toContain("--acp");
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
  });
});

test("swaps a Desktop request_id-first Gemini session to plain Claude using --resume when a transcript exists", async () => {
  await inScene({ pipeSpawn: multiSwitchPlanFor(GEMINI_LAUNCH_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${DESKTOP_INIT}\n`);
    const running = runPipe(
      ["--root", daemon.root, "--name", SEAT, "--group", GROUP, "--", PROGRAM, ...GEMINI_LAUNCH_ARGS],
      deps,
    );
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started on acp");
    const [first] = host.started;
    if (first !== undefined) {
      host.setSessionId(first.pid, SESSION_ID);
    }
    host.send(`${DESKTOP_SET_FABLE}\n`);
    await until(() => host.started.length === SECOND_LAUNCH, "swapped to plain claude");
    const [, plain] = host.started;
    expect(host.releasedScopes).toEqual([SCOPE]);
    expect(plain?.argv).toEqual([
      ...WRAPPER,
      PROGRAM,
      "--input-format",
      "stream-json",
      "--model=claude-fable-5-2",
      `--resume=${SESSION_ID}`,
    ]);
    await until(
      () => replayedLinesMatch(plain?.read?.join("") ?? "", DESKTOP_INIT, [DESKTOP_SET_FABLE]),
      "replayed init+set_model",
    );
    plain?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("uses --session-id instead of --resume when a fresh zero-turn Gemini session switches to plain Claude", async () => {
  await inScene({ pipeSpawn: multiSwitchPlanFor(GEMINI_LAUNCH_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.setHasTranscript(SESSION_ID, false);
    host.send(`${DESKTOP_INIT}\n`);
    const running = runPipe(
      ["--root", daemon.root, "--name", SEAT, "--group", GROUP, "--", PROGRAM, ...GEMINI_LAUNCH_ARGS],
      deps,
    );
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
  });
});
