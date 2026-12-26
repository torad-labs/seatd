import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { inScene, PROGRAM, until, WRAPPER } from "./_pipe-scene.ts";
import { cliArgv, replayedLinesMatch, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

const ARGS = ["--input-format", "stream-json", "--resume=cfb182dd-0000-4000-8000-000000000001"];
const INIT = '{"type":"control_request","request_id":"init","request":{"subtype":"initialize"}}';
const TO_AGY =
  '{"type":"control_request","request_id":"to-acp","request":{"subtype":"set_model","model":"claude-antigravity--gem-4-neon"}}';
const TO_NATIVE =
  '{"type":"control_request","request_id":"to-native","request":{"subtype":"set_model","model":"claude-sonnet-4-6"}}';

const PINNED_LINE = '{"type":"user","message":{"role":"user","content":"stale pinned"}}';
const FOLLOW_LINE = '{"type":"user","message":{"role":"user","content":"follow-up"}}';

test("only the actual agy child gets a cancel scope, and rejecting its stale input preserves the next turn", async () => {
  const args = ["--agy", ...ARGS]; // The native program also accepts its own --agy flag.
  await inScene({ pipeSpawn: switchPlan(PROGRAM, args), pipeInput: [] }, async ({ daemon, host, deps }) => {
    wireHost(host);
    host.send(`${INIT}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, args), deps);
    const currentScope = (): unknown => daemon.sent("pipeInput").at(-1)?.cancelScope;

    await until(() => daemon.sent("pipeInput").length === 1, "first child asks for input");
    expect(currentScope()).toBeUndefined();
    host.send(`${TO_AGY}\n`);
    await until(
      () => host.started.at(-1)?.read?.includes(`${TO_AGY}\n`) === true,
      "agy child receives input",
    );
    daemon.offer({ ok: true, result: {} });
    await until(() => typeof currentScope() === "string", "agy scope advertised");

    host.send(`${TO_NATIVE}\n`);
    await until(
      () => host.started.at(-1)?.read?.includes(`${TO_NATIVE}\n`) === true,
      "native child receives input",
    );
    const pinned = { id: "p-1", line: PINNED_LINE, isPinned: true };
    daemon.offer({ ok: true, result: pinned });
    await until(
      () => daemon.sent("pipeInput").at(-1)?.unwritten === pinned.id,
      "pinned line returned unwritten",
    );
    expect(currentScope()).toBeUndefined();
    // The ask names the program that runs now, by which seatd tells the line's program was replaced.
    const children = daemon.sent("pipeInput").map((ask) => ask.childId);
    expect(children.at(-1)).toBeString();
    expect(children.indexOf(children.at(-1))).toBeGreaterThan(children.indexOf(children[0]));
    const native = host.started.at(-1);
    daemon.offer({ ok: true, result: { id: "p-2", line: FOLLOW_LINE } });
    await until(() => daemon.sent("pipeInput").at(-1)?.written === "p-2", "the follow-up acknowledged");
    expect(native?.read?.join("")).not.toContain(pinned.line);
    expect(replayedLinesMatch(native?.read?.join("") ?? "", INIT, [TO_NATIVE, FOLLOW_LINE])).toBe(true);
    native?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
  });
});

const AGY_SWITCH: JsonObject = {
  prefix: "claude-antigravity--",
  translator: TRANSLATOR,
  translatorArgs: ["--agy"],
  standInFlag: "--stands-in-for",
};
const CODEX_SWITCH: JsonObject = {
  ...AGY_SWITCH,
  prefix: "claude-codex--",
  translatorArgs: ["--codex"],
};

for (const variant of [
  {
    name: "Codex with agy first in the plan",
    modeArgs: ["--codex", "--agy"],
    modelSwitches: [AGY_SWITCH, CODEX_SWITCH],
    isScoped: false,
  },
  { name: "agy without a switch plan", modeArgs: ["--agy"], modelSwitches: [], isScoped: true },
  {
    name: "agy from source",
    executable: "/test/bin/bun",
    modeArgs: ["/test/seatd-pipe.ts", "--agy"],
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

test("direct agy advertises a cancel scope despite Codex listed first and drops it and translator flags on return", async () => {
  const args = ["--agy", "--extra-settings=/project/one.json", `--stands-in-for=${PROGRAM}`, ...ARGS];
  await inScene(
    { pipeSpawn: switchPlan(TRANSLATOR, args, { modelSwitches: [CODEX_SWITCH, AGY_SWITCH] }), pipeInput: [] },
    async ({ daemon, host, deps }) => {
      wireHost(host);
      host.send(`${INIT}\n`);
      const running = runPipe(cliArgv(daemon.root, TRANSLATOR, args), deps);
      await until(() => daemon.sent("pipeInput").length === 1, "agy launcher asks for input");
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
