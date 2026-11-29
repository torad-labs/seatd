import { expect, test } from "bun:test";
import daemonProfiles from "../../../apps/feature-daemon/src/features/harnesses/default-profiles.json" with {
  type: "json",
};
import localDefaults from "./pipe-local-defaults.json" with { type: "json" };
import { localSwitchesOf } from "./pipe-local-plan.policy.ts";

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
});
