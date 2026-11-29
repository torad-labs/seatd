import { expect, test } from "bun:test";
import { inScene, PROGRAM, until, WRAPPER } from "./_pipe-scene.ts";
import { cliArgv, switchPlan, TRANSLATOR, TRANSLATOR_ARGS, wireHost } from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * What the launcher puts in a translator's own arguments from what the daemon holding the seat advertises. A daemon
 * advertising `pipe-peer-socket` reaches its own bridge by the `bridge` mark in the session record, so the launcher
 * tells the bridge it may name the peer socket it serves there, and `pipe-model-switch.service.integration.test.ts`
 * asserts that `--peer-socket=on` in every argv it checks. This file holds the other side: a daemon that advertises
 * nothing is never told, and its bridge keeps the record that daemon has always read.
 */

const TRANSLATOR_MODEL = "claude-antigravity--gem-4-neon";
const INITIALIZE = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';

test("a seat under a daemon from before the peer-socket rule starts the translator without that flag", async () => {
  const geminiArgs = ["--input-format", "stream-json", `--model=${TRANSLATOR_MODEL}`];
  await inScene(
    { hasPeerSocket: false, pipeSpawn: switchPlan(PROGRAM, geminiArgs) },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      host.send(`${INITIALIZE}\n`);
      const running = runPipe(cliArgv(daemon.root, PROGRAM, geminiArgs), deps);
      await until(() => host.started.length === 1, "started on the translator");
      // Such a daemon reaches its own bridge by the socket a record names, losing the sender's verified identity
      // and holding the seat's one outstanding message, so the bridge is never told to name it.
      expect(host.started[0]?.argv).toEqual([
        ...WRAPPER,
        TRANSLATOR,
        ...TRANSLATOR_ARGS,
        `--stands-in-for=${PROGRAM}`,
        ...geminiArgs,
      ]);

      host.started[0]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
  );
});
