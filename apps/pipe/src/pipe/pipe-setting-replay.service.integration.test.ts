import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { answerDrain } from "./_pipe-clear-scene.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, TRANSLATOR, wireHost } from "./_pipe-switch-scene.ts";
import {
  DESKTOP_SESSION,
  INITIALIZE,
  OLD_INIT,
  PLAIN_ARGS,
  SET_TRANSLATOR,
  TRANSLATOR_MODEL,
} from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

const TRANSLATOR_ARGS = [
  `--stands-in-for=${PROGRAM}`,
  "--input-format",
  "stream-json",
  `--model=${TRANSLATOR_MODEL}`,
];
const PLAIN =
  '{"type":"control_request","request_id":"back","request":{"subtype":"set_model","model":"claude-sonnet-4-6"}}';
const DENIAL =
  '{"type":"control_request","request_id":"rule","request":{"subtype":"apply_flag_settings","settings":{"permissions":{"deny":["mcp__ccd_session__start_session"]}}}}';

test.each([
  { program: TRANSLATOR, args: TRANSLATOR_ARGS, change: PLAIN, changeId: "back" },
  { program: PROGRAM, args: PLAIN_ARGS, change: SET_TRANSLATOR, changeId: "r1" },
])("only settings accepted by $program survive replacement", async ({ program, args, change, changeId }) => {
  await inScene({ pipeSpawn: switchPlan(program, args) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${DENIAL}\n${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, program, args), desktop.deps);
    await until(() => daemon.reports().length === 1, "program started");
    const [first] = host.started;
    await until(
      () => first?.read?.join("").includes(INITIALIZE) === true,
      "program read the restriction and init",
    );
    first?.say(
      '{"type":"control_response","response":{"request_id":"rule","subtype":"success","response":{}}}',
    );
    first?.say(OLD_INIT);
    const accepted =
      '{"type":"control_request","request_id":"kept","request":{"subtype":"apply_flag_settings","settings":{"effortLevel":"high"}}}';
    const refused =
      '{"type":"control_request","request_id":"lost","request":{"subtype":"apply_flag_settings","settings":{"effortLevel":"low"}}}';
    host.send(`${accepted}\n${refused}\n`);
    await until(() => first?.read?.join("").includes(refused) === true, "settings reached program");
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
    host.send(`${change}\n`);
    if (program === TRANSLATOR) {
      await answerDrain(first);
    }
    await until(
      () => host.started[1]?.read?.join("").includes(change) === true,
      "next program received the model",
    );
    const [, next] = host.started;
    const replayed = next?.read?.join("");
    await acceptSwitch(next, changeId);
    next?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
    expect(replayed).toContain('"deny":["mcp__ccd_session__start_session"]');
    expect(replayed).toContain('"effortLevel":"high"');
    expect(replayed).not.toContain('"effortLevel":"low"');
  });
});
