import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { answerDrain } from "./_pipe-clear-scene.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { cliArgv, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, OLD_INIT, TRANSLATOR_MODEL } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

test("only the effort the translator accepted is replayed on a switch back to Claude", async () => {
  const args = [`--stands-in-for=${PROGRAM}`, "--input-format", "stream-json", `--model=${TRANSLATOR_MODEL}`];
  await inScene({ pipeSpawn: switchPlan(TRANSLATOR, args) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, TRANSLATOR, args), desktop.deps);
    await until(() => daemon.reports().length === 1, "translator started");
    const [first] = host.started;
    first?.say(OLD_INIT);
    const accepted =
      '{"type":"control_request","request_id":"kept","request":{"subtype":"apply_flag_settings","settings":{"effortLevel":"high"}}}';
    const refused =
      '{"type":"control_request","request_id":"lost","request":{"subtype":"apply_flag_settings","settings":{"effortLevel":"low"}}}';
    host.send(`${accepted}\n${refused}\n`);
    await until(() => first?.read?.join("").includes(refused) === true, "settings reached translator");
    first?.say(
      '{"type":"control_response","response":{"request_id":"kept","subtype":"success","response":{}}}',
    );
    first?.say(
      '{"type":"control_response","response":{"request_id":"lost","subtype":"error","error":"unsupported effort"}}',
    );
    await until(
      () => desktop.seen().some((line) => line.includes("unsupported effort")),
      "denial reached Desktop",
    );
    const plain =
      '{"type":"control_request","request_id":"back","request":{"subtype":"set_model","model":"claude-sonnet-4-6"}}';
    host.send(`${plain}\n`);
    await answerDrain(first);
    await until(
      () => host.started[1]?.read?.join("").includes(plain) === true,
      "next program received the model",
    );
    const [, next] = host.started;
    const replayed = next?.read?.join("");
    next?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
    expect(replayed).toContain('"effortLevel":"high"');
    expect(replayed).not.toContain('"effortLevel":"low"');
  });
});
