import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { inScene, PROGRAM, until, WRAPPER } from "./_pipe-scene.ts";
import { cliArgv, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

const ARGS = ["--input-format", "stream-json", "--resume=cfb182dd-0000-4000-8000-000000000001"];
const INIT = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const TO_ACP =
  '{"type":"control_request","request_id":"to-acp","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const TO_NATIVE =
  '{"type":"control_request","request_id":"to-native","request":{"subtype":"set_model","model":"claude-sonnet-4-6"}}';

test("the relay advertises UUID cancellation for ACP and won't carry a pinned line into native Claude", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, ARGS), pipeInput: [] }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INIT}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, ARGS), deps);
    const currentScope = (): unknown => daemon.sent("pipeInput").at(-1)?.cancelScope;

    await until(() => daemon.sent("pipeInput").length === 1, "first child asks for input");
    expect(currentScope()).toBeUndefined();
    host.send(`${TO_ACP}\n`);
    await until(
      () => host.started.at(-1)?.read?.includes(`${TO_ACP}\n`) === true,
      "ACP child receives input",
    );
    daemon.offer({ ok: true, result: {} });
    await until(() => typeof currentScope() === "string", "ACP scope advertised");

    host.send(`${TO_NATIVE}\n`);
    await until(
      () => host.started.at(-1)?.read?.includes(`${TO_NATIVE}\n`) === true,
      "native child receives input",
    );
    const pinned = { id: "old-cancel", line: "cancel on the replaced bridge", isPinned: true };
    daemon.offer({ ok: true, result: pinned });
    await until(
      () => daemon.sent("pipeInput").at(-1)?.unwritten === pinned.id,
      "pinned line returned unwritten",
    );
    expect(currentScope()).toBeUndefined();
    const native = host.started.at(-1);
    expect(native?.read?.join("")).not.toContain(pinned.line);
    daemon.offer({ ok: true, result: {} });
    native?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

const ACP_SWITCH: JsonObject = {
  prefix: "claude-antigravity--",
  translator: TRANSLATOR,
  translatorArgs: ["--acp"],
  standInFlag: "--stands-in-for",
};
const CODEX_SWITCH: JsonObject = {
  ...ACP_SWITCH,
  prefix: "claude-codex--",
  translatorArgs: ["--codex"],
};

for (const variant of [
  {
    name: "ACP with Codex first in the plan",
    modeArgs: ["--acp"],
    modelSwitches: [CODEX_SWITCH, ACP_SWITCH],
    isScoped: true,
  },
  {
    name: "Codex with ACP first in the plan",
    modeArgs: ["--codex", "--acp"],
    modelSwitches: [ACP_SWITCH, CODEX_SWITCH],
    isScoped: false,
  },
  { name: "ACP without a switch plan", modeArgs: ["--acp"], modelSwitches: [], isScoped: true },
  {
    name: "ACP from source",
    executable: "/test/bin/bun",
    modeArgs: ["/test/seatd-pipe.ts", "--acp"],
    modelSwitches: [],
    isScoped: true,
  },
]) {
  test(`a direct launch without a model advertises the running mode: ${variant.name}`, async () => {
    const args = [...variant.modeArgs, `--stands-in-for=${PROGRAM}`, ...ARGS];
    const executable = variant.executable ?? TRANSLATOR;
    const pipeSpawn = switchPlan(executable, args, { modelSwitches: variant.modelSwitches });
    await inScene({ pipeSpawn, pipeInput: [] }, async ({ daemon, host, deps }) => {
      wireHost(host);
      host.send(`${INIT}\n`);
      const running = runPipe(cliArgv(daemon.root, executable, args), deps);
      await until(() => daemon.sent("pipeInput").length === 1, "direct child asks for input");
      const advertisesScope = typeof daemon.sent("pipeInput")[0]?.cancelScope === "string";
      host.started[0]?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(advertisesScope).toBe(variant.isScoped);
    });
  });
}

test("a direct ACP launch swaps back to plain Claude without translator flags or a cancel scope", async () => {
  const args = ["--acp", "--agy-reads=off", `--stands-in-for=${PROGRAM}`, ...ARGS];
  await inScene(
    { pipeSpawn: switchPlan(TRANSLATOR, args), pipeInput: [] },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      host.send(`${INIT}\n`);
      const running = runPipe(cliArgv(daemon.root, TRANSLATOR, args), deps);
      await until(() => daemon.sent("pipeInput").length === 1, "ACP launcher asks for input");
      expect(typeof daemon.sent("pipeInput")[0]?.cancelScope).toBe("string");

      host.send(`${TO_NATIVE}\n`);
      await until(
        () => host.started.at(-1)?.read?.includes(`${TO_NATIVE}\n`) === true,
        "native child receives input",
      );
      daemon.offer({ ok: true, result: {} });
      await until(() => daemon.sent("pipeInput").length === 2, "native launcher asks for input");
      const native = host.started.at(-1);
      native?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
      expect(native?.argv).toEqual([...WRAPPER, PROGRAM, ...ARGS, "--model=claude-sonnet-4-6"]);
      expect(daemon.sent("pipeInput").at(-1)?.cancelScope).toBeUndefined();
    },
  );
});

test("a plain program's own --acp option does not make it a capable translator", async () => {
  const args = ["--acp", ...ARGS];
  await inScene({ pipeSpawn: switchPlan(PROGRAM, args), pipeInput: [] }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INIT}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), deps);
    await until(() => daemon.sent("pipeInput").length === 1, "plain launcher asks for input");
    host.started[0]?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
    expect(daemon.sent("pipeInput")[0]?.cancelScope).toBeUndefined();
  });
});
