import { expect, test } from "bun:test";
import type { JsonRecord } from "../acp/acp.types.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, OLD_INIT, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * The next program works in the last folder the one before it took. A folder that is not there is answered success
 * with `status: "rejected"` and the program stays where it was, so that folder is not the one replayed.
 */

function moveTo(requestId: string, path: string): string {
  return JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", requestId],
      ["request", { subtype: "set_cwd", path }],
    ]),
  );
}

function answered(requestId: string, response: JsonRecord): string {
  return JSON.stringify({
    type: "control_response",
    response: wireObject([
      ["request_id", requestId],
      ["subtype", "success"],
      ["response", response],
    ]),
  });
}

test("a rejected folder does not take the place of the last one the program moved to", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PLAIN_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, PLAIN_ARGS), desktop.deps);
    await until(() => daemon.reports().length === 1, "program started");
    const [first] = host.started;
    first?.say(OLD_INIT);
    host.send(`${moveTo("taken", "/work/b")}\n${moveTo("gone", "/work/gone")}\n`);
    await until(() => first?.read?.join("").includes("/work/gone") === true, "program read both folders");
    first?.say(answered("taken", { status: "ok", cwd: "/work/b", changed: true }));
    first?.say(answered("gone", { status: "rejected", reason: "not_found" }));
    await until(
      () => desktop.seen().some((line) => line.includes("not_found")),
      "the rejection reached Desktop",
    );
    host.send(`${SET_TRANSLATOR}\n`);
    await until(
      () => host.started[1]?.read?.join("").includes(SET_TRANSLATOR) === true,
      "next program received the model",
    );
    const [, next] = host.started;
    const replayed = next?.read?.join("") ?? "";
    await acceptSwitch(next, "r1");
    next?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);
    expect(replayed).toContain("/work/b");
    expect(replayed).not.toContain("/work/gone");
  });
});
