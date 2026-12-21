import { expect, test } from "bun:test";
import { wireObject } from "../acp/acp-json.policy.ts";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { asDesktop } from "./_pipe-desktop.ts";
import { inScene, PROGRAM, until } from "./_pipe-scene.ts";
import { acceptSwitch, cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION, INITIALIZE, OLD_INIT, PLAIN_ARGS, SET_TRANSLATOR } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * A folder Desktop granted is replayed to the next program only for the place it was granted for (#135): a link
 * retargeted after the grant is left out of the replayed write, and a launch folder (`--add-dir`) retargeted after the
 * grant is left out of the next program's arguments; a folder that stayed put is kept. The file system
 * is the edge: the scene's `realPlaceOf` is a table of links the test moves.
 */

const ARGS: readonly string[] = [...PLAIN_ARGS, "--add-dir", "/work/launch-moved", "/work/launch-stays"];
const PERMISSIONS = { additionalDirectories: ["/work/moved", "/work/stays"], deny: ["WebFetch"] };
const GRANT = JSON.stringify(
  wireObject([
    ["type", "control_request"],
    ["request_id", "grant"],
    ["request", { subtype: "apply_flag_settings", settings: { permissions: PERMISSIONS } }],
  ]),
);

test("a granted or launch folder whose link moved after the grant is not given the next program", async () => {
  const links = new Map([
    ["/work/moved", "/work/first-place"],
    ["/work/launch-moved", "/work/launch-first"],
  ]);
  const realPlaceOf = (path: string): string | undefined => {
    for (const [link, target] of links) {
      if (path === link || path.startsWith(`${link}/`)) {
        return `${target}${path.slice(link.length)}`;
      }
    }
    return path;
  };
  await inScene({ pipeSpawn: switchPlan(PROGRAM, ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const desktop = asDesktop(deps, { session: DESKTOP_SESSION, bridge: pipeBindings.process.desktop });
    host.send(`${GRANT}\n${INITIALIZE}\n`);
    const running = runPipe(cliArgv(daemon.root, PROGRAM, ARGS), { ...desktop.deps, realPlaceOf });
    await until(() => daemon.reports().length === 1, "program started");
    const [first] = host.started;
    await until(() => first?.read?.join("").includes(INITIALIZE) === true, "program read the grant and init");
    first?.say(
      '{"type":"control_response","response":{"request_id":"grant","subtype":"success","response":{}}}',
    );
    first?.say(OLD_INIT);
    await until(
      () => desktop.seen().some((line) => line.includes('"request_id":"grant"')),
      "the grant's answer reached Desktop",
    );
    links.set("/work/moved", "/etc");
    links.set("/work/launch-moved", "/etc");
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
    expect(replayed).toContain('"additionalDirectories":["/work/stays"]');
    expect(replayed).toContain('"deny":["WebFetch"]');
    expect(replayed).not.toContain("/work/moved");
    expect(next?.argv).toContain("--add-dir=/work/launch-stays");
    expect(next?.argv.join(" ")).not.toContain("/work/launch-moved");
  });
});
