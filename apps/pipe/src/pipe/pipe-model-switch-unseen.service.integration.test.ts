import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, SCOPE, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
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
  TRANSLATOR_MODEL,
} from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * What a model switch leaves Desktop when the program had not yet shown its turn, or no replacement could be started
 * (32-pipe-seats.md section 2.1), driven through the whole launcher. A turn is open from the moment a user line goes
 * to the program, whether Desktop sent it or seatd put it in, so a swap before the program echoed it still ends it.
 * A replacement that ends before its scope leaves Desktop told, after the stopped program's lines, that the switch
 * was refused and the turn ended, before the launcher ends.
 */

const SEATD_LINE = '{"type":"user","message":{"role":"user","content":"A message from another seat"}}';
const ENDED = `result error_during_execution ${SESSION_ID}`;
const IDLE = `system session_state_changed idle ${SESSION_ID}`;
const REPLACEMENT_EXIT = 3;

test("a swap before the program echoed the user line still ends that turn, before the replacement's lines", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n${BRIEF}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    const [first] = host.started;
    await until(() => first?.read?.join("").endsWith(`${BRIEF}\n`) === true, "the brief reached the program");
    first?.say(OLD_INIT);
    await until(() => desktop.seen().length === 1, "the program's init");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === 2, "the translator started");
    const [, translator] = host.started;
    translator?.say(NEW_INIT);
    await until(() => desktop.seen().includes(NEW_INIT), "the translator's own output");

    const seen = desktop.seen();
    expect(seen.map(summaryOf).slice(1, -1)).toEqual([ENDED, IDLE]);
    expect([seen[0], seen.at(-1)]).toEqual([OLD_INIT, NEW_INIT]);
    await acceptSwitch(translator, "r1");
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a line seatd put in opens the turn too, so a swap before the program shows it ends that turn", async () => {
  const pipeInput = [{ ok: true, result: { id: "7", line: SEATD_LINE } }];
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS), pipeInput }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(
      () => host.started[0]?.read?.join("").endsWith(`${SEATD_LINE}\n`) === true,
      "seatd's line written",
    );
    const [first] = host.started;
    first?.say(OLD_INIT);
    await until(() => desktop.seen().length === 1, "the program's init");

    host.send(`${SET_TRANSLATOR}\n`);
    await until(() => host.started.length === 2, "the translator started");
    const [, translator] = host.started;
    translator?.say(NEW_INIT);
    await until(() => desktop.seen().includes(NEW_INIT), "the translator's own output");

    expect(desktop.seen().map(summaryOf).slice(1, -1)).toEqual([ENDED, IDLE]);
    await acceptSwitch(translator, "r1");
    translator?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

test("a replacement that ends before its scope leaves Desktop told the switch failed and the turn ended", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.onStart((process, index) => {
      if (index === 0) {
        process.moveTo(SCOPE);
        return;
      }
      process.end({ code: REPLACEMENT_EXIT, signal: undefined });
    });
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n${BRIEF}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "started");
    host.started[0]?.say(OLD_INIT);
    await until(() => desktop.seen().length === 1, "the program's init");

    host.send(`${SET_TRANSLATOR}\n`);
    expect(await running).toBe(REPLACEMENT_EXIT);

    const seen = desktop.seen();
    expect(seen[0]).toBe(OLD_INIT);
    expect(seen.slice(1).map(summaryOf)).toEqual(["control_response error r1", ENDED, IDLE]);
    expect(seen[1]).toContain(`The program for ${TRANSLATOR_MODEL} could not be started`);
    expect(seen[2]).toContain("the model was not changed");
  });
});
