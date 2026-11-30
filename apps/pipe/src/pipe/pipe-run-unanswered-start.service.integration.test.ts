import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { hostDeps } from "./_pipe-host.ts";
import { CALLER_ENV, PROGRAM, until } from "./_pipe-scene.ts";
import { type Answer, type ScriptedDaemon, scriptedDaemon } from "./_pipe-scripted-daemon.ts";
import { cliArgv, replayedLinesMatch, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A Desktop session that switches its model while seatd has not answered the launcher's report that its program
 * started (32-pipe-seats.md section 2.1), as when seatd takes the plan and then stalls, or restarts, before it answers.
 * Desktop's input waits at a `set_model` line until the swap is allowed, so the swap must not wait for seatd's answer:
 * the report is written on the connection the replacement's reports go out on, and seatd answers a connection's
 * requests in the order they came, so it still hears of the start before the replacement. And the launcher ends with
 * its program, as Desktop's session does, whether or not seatd answered. The daemon here answers the plan and nothing
 * after it; the program is the host's process table (`_pipe-host.ts`).
 */

const PLAIN_ARGS = ["--input-format", "stream-json", "--resume=cfb182dd-0000-4000-8000-000000000001"];
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const SET_GEMINI =
  '{"type":"control_request","request_id":"r1","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const AFTER = '{"type":"user","message":{"role":"user","content":"still here"}}';
const SECOND_LAUNCH = 2;
/**
 * Each report to the stalled daemon waits out its 2 s bound (EXIT_REPORT_MS): the swap's `replacing` and `replaced`,
 * and the exit's. Bun's 5 s default is less than the three.
 */
const TEST_TIMEOUT_MS = 15_000;

/** A seatd that answers the hello and the plan, and holds every request after them unanswered. */
function stalledAfterPlan(plan: JsonValue): Promise<ScriptedDaemon> {
  return scriptedDaemon((verb: string): Answer => {
    if (verb === "pipeSpawn") {
      return plan;
    }
    return "hold";
  });
}

test(
  "a model switch goes through while seatd has not answered the start report, seatd hears of it after the start, and the launcher ends with its program",
  async () => {
    const daemon = await stalledAfterPlan(switchPlan(PROGRAM, PLAIN_ARGS));
    const { host, deps } = hostDeps(CALLER_ENV);
    try {
      wireHost(host);
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), deps);
      await until(() => daemon.heard.includes("pipeReport:started"), "the start report, unanswered");

      host.send(`${SET_GEMINI}\n${AFTER}\n`);
      await until(() => host.started.length === SECOND_LAUNCH, "the translator started");
      const [, translator] = host.started;
      expect(translator?.argv).toContain(TRANSLATOR);
      await until(
        () => replayedLinesMatch(translator?.read?.join("") ?? "", INITIALIZE, [SET_GEMINI, AFTER]),
        "Desktop's lines carried to the translator",
      );
      expect(daemon.heard.indexOf("pipeReport:started")).toBeLessThan(
        daemon.heard.indexOf("pipeReport:replacing"),
      );

      translator?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    } finally {
      daemon.end();
    }
  },
  TEST_TIMEOUT_MS,
);
