import { expect, test } from "bun:test";
import daemonProfiles from "../../../apps/daemon/src/features/harnesses/default-profiles.json" with {
  type: "json",
};
import localDefaults from "./pipe-local-defaults.json" with { type: "json" };
import { localSwitchesOf } from "./pipe-local-plan.policy.ts";

const GEMINI = "claude-antigravity--";
const AGY_BRIDGE = ["--agy"];

test("the daemon and standalone launcher route the same Desktop harnesses and default models", () => {
  const daemonClaude = daemonProfiles.find((profile) => profile.provider === "claude");
  expect(daemonClaude?.pipeHarnessMap).toMatchObject({
    program: localDefaults.program,
    families: localDefaults.families,
    harnesses: localDefaults.harnesses,
  });

  // The standalone launcher supplies its own executable; only the routing and argv schema should agree.
  const local = localSwitchesOf({ kind: "absent" }, { path: "/seatd-pipe", leadingArgs: [] });
  expect(daemonClaude?.pipeModelSwitches).toMatchObject(
    local.switches.map(({ modelSwitch: { prefix, translatorArgs, standInFlag } }) => ({
      prefix,
      translatorArgs,
      standInFlag,
    })),
  );

  // Every shipped route for a Gemini model starts seatd-pipe's own agy bridge, in each place a route is written.
  // Claude Desktop is never spoken for over ACP, which reports no subagents.
  const routes = [
    daemonClaude?.pipeModelSwitch,
    ...(daemonClaude?.pipeModelSwitches ?? []),
    daemonClaude?.pipeHarnessMap?.harnesses.antigravity,
    localDefaults.harnesses.antigravity,
    ...local.switches.map(({ modelSwitch }) => modelSwitch),
  ].filter((route) => JSON.stringify(route ?? {}).includes(GEMINI));
  expect(routes.length).toBeGreaterThanOrEqual(local.switches.length);
  for (const route of routes) {
    expect(route?.translatorArgs).toEqual(AGY_BRIDGE);
  }
});
