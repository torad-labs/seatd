import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { answerDrain } from "./_pipe-clear-scene.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, SCOPE, until } from "./_pipe-scene.ts";
import {
  acceptSwitch,
  cliArgv,
  desktopInputOf,
  replayedLinesMatch,
  switchPlan,
  wireHost,
} from "./_pipe-switch-scene.ts";
import {
  BRIEF,
  DESKTOP_SESSION,
  INITIALIZE,
  NEW_INIT,
  OLD_INIT,
  PLAIN_ARGS,
  SESSION_ID,
  SET_TRANSLATOR,
  summaryOf,
} from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A Desktop session whose model is changed to another translator's while a turn runs (32-pipe-seats.md section 2.1),
 * driven through the whole launcher: Desktop sees the stopped program's lines, one `result` that ends the turn, and
 * then the replacement's own output, and its next message reaches the replacement. What the stopped program left open
 * is closed: Desktop's requests it never answered are asked of the replacement when it can answer them as well and are
 * answered otherwise, and its own requests to Desktop are withdrawn. A line
 * seatd puts in before the replacement answers the switch is handed back, and reaches the replacement once it has; it
 * is said unwritten when no replacement takes over. A second switch waits for the replacement's answer to the first.
 */

const NEXT = '{"type":"user","message":{"role":"user","content":"And then?"}}';
const OLD_ECHO = `{"type":"user","message":{"role":"user","content":"Run the brief"},"session_id":"${SESSION_ID}","isReplay":true}`;
const OLD_STREAM = `{"type":"stream_event","event":{"type":"message_start"},"session_id":"${SESSION_ID}"}`;
const SEATD_LINE = '{"type":"user","message":{"role":"user","content":"A message from another seat"}}';
const SEATD_LINE_ID = "7";
const TURN_LINES = [OLD_INIT, OLD_ECHO, OLD_STREAM] as const;
const PAUSE_FOR_LINE_MS = 25;
const THIRD_LAUNCH = 3;

function permissionAsk(requestId: string): string {
  return `{"type":"control_request","request_id":"${requestId}","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}}`;
}

function desktopAsk(requestId: string, subtype: string): string {
  return `{"type":"control_request","request_id":"${requestId}","request":{"subtype":"${subtype}"}}`;
}

function answer(requestId: string): string {
  return `{"type":"control_response","response":{"subtype":"success","request_id":"${requestId}","response":{}}}`;
}

const MODE_ASK = desktopAsk("mode-1", "set_permission_mode");
// Desktop answered the second permission and asked three questions, of which only context was answered.
const DESKTOP_REQUESTS: readonly string[] = [
  answer("perm-2"),
  desktopAsk("int-1", "interrupt"),
  MODE_ASK,
  desktopAsk("ctx-1", "get_context_usage"),
];

test("a swap resolves outstanding control requests and ends the old turn once before handing off the next message", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n${BRIEF}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    const opening = [...TURN_LINES, permissionAsk("perm-1"), permissionAsk("perm-2")];
    for (const line of opening) {
      first?.say(line);
    }
    await until(() => desktop.seen().length === opening.length, "the program's asks");
    host.send(`${DESKTOP_REQUESTS.join("\n")}\n`);
    await until(
      () => first?.read?.join("").includes('"ctx-1"') === true,
      "Desktop's asks reached the program",
    );
    first?.say(answer("ctx-1"));
    await until(() => desktop.seen().length === opening.length + 1, "the program's answer");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === 2, "the translator started");
    const [, translator] = host.started;
    translator?.say(NEW_INIT);
    // The mode the stopped program never answered is asked of the translator, and Desktop hears its answer alone.
    await until(() => translator?.read?.join("").includes('"mode-1"') === true, "the mode asked again");
    translator?.say(answer("mode-1"));
    await acceptSwitch(translator, "r1");
    await until(() => desktop.seen().includes(answer("r1")), "the translator's answer to the switch");
    host.send(`${NEXT}\n`);
    await until(() => translator?.read?.join("").endsWith(`${NEXT}\n`) === true, "the next message");
    const seen = desktop.seen();
    const prefix = [...opening, answer("ctx-1")];
    expect(seen.slice(0, prefix.length)).toEqual(prefix);
    const replacement = [NEW_INIT, answer("mode-1"), answer("r1")];
    expect(seen.slice(-replacement.length)).toEqual(replacement);
    const closed = seen.slice(prefix.length, -replacement.length);
    expect(closed.map(summaryOf)).toEqual([
      "control_response success int-1",
      "control_cancel_request perm-1",
      `result error_during_execution ${SESSION_ID}`,
      `system session_state_changed idle ${SESSION_ID}`,
    ]);
    expect(closed.at(-2)).toContain("This turn was stopped to switch models.");
    const given = [MODE_ASK, SET_TRANSLATOR, NEXT];
    expect(replayedLinesMatch(desktopInputOf(translator), INITIALIZE, given)).toBe(true);
    expect(first?.read?.join("")).not.toContain(NEXT);

    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a line seatd puts in before the replacement answers the switch is handed back, then reaches the replacement", async () => {
  await inScene(
    { pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS), pipeInput: [] },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      host.onStart((process, index) => {
        if (index === 0) {
          process.moveTo(SCOPE);
          return;
        }
        if (index > 1) {
          process.end({ code: 1, signal: undefined });
        }
      });
      const desktop = asDesktop(deps, {
        session: DESKTOP_SESSION,
        bridge: pipeBindings.process.desktop,
      });
      host.send(`${INITIALIZE}\n${BRIEF}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
      await until(
        () => host.started.length === 1 && daemon.sent("pipeInput").length === 1,
        "asking for lines",
      );
      host.holdLooks();
      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === 2, "the translator started, not yet in its scope");
      daemon.offer({ ok: true, result: { id: SEATD_LINE_ID, line: SEATD_LINE } });
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      const [, translator] = host.started;
      translator?.moveTo(SCOPE);
      host.releaseLooks();

      await until(
        () => daemon.sent("pipeInput").some((args) => args.unwritten === SEATD_LINE_ID),
        "seatd heard the line waits for the switch's answer",
      );
      const duringSwap = daemon.sent("pipeInput").find((args) => args.unwritten === SEATD_LINE_ID);
      expect(duringSwap?.childId).toBeDefined();
      expect(duringSwap?.childId).not.toBe(daemon.sent("pipeInput")[0]?.childId);
      await acceptSwitch(translator, "r1");
      daemon.offer({ ok: true, result: { id: SEATD_LINE_ID, line: SEATD_LINE } });
      await until(
        () =>
          replayedLinesMatch(desktopInputOf(translator), INITIALIZE, [SET_TRANSLATOR, SEATD_LINE]) &&
          daemon.sent("pipeInput").some((args) => args.written === SEATD_LINE_ID),
        "seatd's line reached the translator and was said written",
      );
      expect(daemon.sent("pipeInput").find((args) => args.unwritten === SEATD_LINE_ID)).toMatchObject({
        unwrittenReason: expect.stringContaining("has not answered the switch"),
      });
      expect(host.started[0]?.read?.join("")).not.toContain(SEATD_LINE);

      translator?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
  );
});

test("a line seatd puts in while a swap runs is said unwritten when the replacement ends before its scope", async () => {
  await inScene(
    { pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS), pipeInput: [] },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      host.onStart((process, index) => {
        if (index === 0) {
          process.moveTo(SCOPE);
          return;
        }
        if (index > 1) {
          process.end({ code: 1, signal: undefined });
        }
      });
      const desktop = asDesktop(deps, {
        session: DESKTOP_SESSION,
        bridge: pipeBindings.process.desktop,
      });
      host.send(`${INITIALIZE}\n${BRIEF}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
      await until(
        () => host.started.length === 1 && daemon.sent("pipeInput").length === 1,
        "asking for lines",
      );

      host.holdLooks();
      host.send(`${SET_TRANSLATOR}\n`);
      await until(() => host.started.length === 2, "the translator started, not yet in its scope");
      daemon.offer({ ok: true, result: { id: SEATD_LINE_ID, line: SEATD_LINE } });
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      host.started[1]?.end({ code: 1, signal: undefined });
      host.releaseLooks();

      await running;
      await until(
        () => daemon.sent("pipeInput").some((args) => args.unwritten === SEATD_LINE_ID),
        "seatd heard the line was not written",
      );
      expect(daemon.sent("pipeInput").some((args) => args.written === SEATD_LINE_ID)).toBe(false);
    },
  );
});

test("a second switch waits for the replacement to answer the first, and Desktop hears that answer once", async () => {
  const setPlain =
    '{"type":"control_request","request_id":"r2","request":{"subtype":"set_model","model":"claude-fable-5-2"}}';
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.started[0]?.say(OLD_INIT);
    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === 2, "the translator started");
    host.started[1]?.say(NEW_INIT);
    await until(() => desktop.seen().includes(NEW_INIT), "the translator's own output");

    host.send(`${setPlain}\n`);
    await Bun.sleep(PAUSE_FOR_LINE_MS);
    const isStartedBeforeAnswer = host.started.length === THIRD_LAUNCH;
    await acceptSwitch(host.started[1], "r1");
    await answerDrain(host.started[1]);
    await until(() => host.started.length === THIRD_LAUNCH, "plain Claude started again");
    expect(isStartedBeforeAnswer).toBe(false);
    expect(
      desktop
        .seen()
        .filter((line) => line.includes('"r1"'))
        .map(summaryOf),
    ).toEqual(["control_response success r1"]);
    await acceptSwitch(host.started[2], "r2");
    host.started[2]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
