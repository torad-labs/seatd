import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { answerDrain, FABLE, GEMINI, inputOf, launchArgsOn, SET_FABLE } from "./_pipe-clear-scene.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { EXIT_REPORT_MS } from "./pipe-exit-report.service.ts";
import { runPipe } from "./pipe-run.service.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";
import { ROUTE_WAIT_MS } from "./pipe-switch-routes.service.ts";
import { type PipeTimer, SYSTEM_TIMER } from "./pipe-timer.service.ts";

/*
 * A model picked while seatd cannot be asked for its routes, and the launcher's last plan lacks the model's or the
 * switch waits for the running program and is decided more than once.
 */

const BRISK_WAIT_MS = 50;
const CODEX_ROUTE: JsonObject = {
  prefix: "claude-oai--",
  translator: TRANSLATOR,
  translatorArgs: ["--codex"],
  standInFlag: "--stands-in-for",
};

/** The host's clock, on which waiting for seatd's routes takes a moment, or never ends while `isStuck` says so. */
function briskTimer(isStuck: () => boolean = (): boolean => false): PipeTimer {
  return {
    ...SYSTEM_TIMER,
    after: (milliseconds: number, fire: () => void): (() => void) => {
      if (milliseconds !== ROUTE_WAIT_MS) {
        return SYSTEM_TIMER.after(milliseconds, fire);
      }
      if (isStuck()) {
        return (): void => undefined;
      }
      return SYSTEM_TIMER.after(BRISK_WAIT_MS, fire);
    },
  };
}

/** The exit of a seat whose seatd is silent is reported for as long as this lasts, so it is short here. */
function briskDeps(deps: PipeRunDeps): PipeRunDeps {
  return {
    ...deps,
    sleep: (milliseconds: number): Promise<void> => {
      if (milliseconds === EXIT_REPORT_MS) {
        return Bun.sleep(BRISK_WAIT_MS);
      }
      return deps.sleep(milliseconds);
    },
  };
}

test("with seatd away, a model the last plan has no route for runs on the one Splice's map turned on since, or on Claude", async () => {
  const pipeSpawn = switchPlan(PROGRAM, PLAIN_ARGS, { modelSwitches: [CODEX_ROUTE] });
  for (const isEnabled of [true, false]) {
    const map = Bun.file(`/tmp/seatd-switch-${crypto.randomUUID()}.json`);
    const row = { family: "antigravity", harness: "antigravity", enabled: isEnabled };
    await Bun.write(map, JSON.stringify({ version: 1, families: [row] }));
    await inScene({ pipeSpawn, routes: { current: "never" } }, async ({ daemon, host, deps }) => {
      wireHost(host);
      const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
      const running = runPipe(
        ["--harness-map", map.name ?? "", ...cliArgv(daemon.root, PROGRAM, PLAIN_ARGS)],
        { ...briskDeps(desktop.deps), timer: briskTimer() },
      );
      await until(() => daemon.reports().length === 1, "started on Claude");
      host.send(`${INITIALIZE}\n${SET_TRANSLATOR}\n`);
      if (isEnabled) {
        await until(() => host.started.length === 2, "the switch to the route turned on since");
        await acceptSwitch(host.started[1], "r1");
      } else {
        await until(() => inputOf(host.started[0]).includes("set_model"), "Claude is given the model");
      }
      expect(host.started.at(-1)?.argv.includes("--agy")).toBe(isEnabled);
      host.started.at(-1)?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    });
    await map.delete();
  }
});

test("a switch that waits for the running program waits for an absent seatd only once", async () => {
  const args = launchArgsOn(GEMINI);
  const script = { pipeSpawn: switchPlan(PROGRAM, args), routes: { current: "never" } } as const;
  await inScene(script, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    const isDrainAsked = (): boolean => inputOf(host.started[0]).includes("seatd_drain_before_replace");
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), {
      ...briskDeps(desktop.deps),
      timer: briskTimer(() => isDrainAsked() && host.started[0]?.signals.length === 0),
    });
    await until(() => daemon.reports().length === 1, "started on the translator");
    host.send(`${INITIALIZE}\n${SET_FABLE}\n`);
    await answerDrain(host.started[0]);
    await until(() => host.started.length === 2, "the switch");
    expect(host.started[1]?.argv).toContain(`--model=${FABLE}`);
    await acceptSwitch(host.started[1], "r-fable");
    host.started[1]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});
