import { expect, test } from "bun:test";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { checkEnvOf } from "./check-env.policy.ts";
import { translatorEnvOf } from "./check-launch.policy.ts";

/*
 * The environment a check run starts its translator with. This protects that nothing ties the run to a seat or a
 * session that is running (seatd's variables under every name, a seat's identity among them, and the session
 * variables), that the agent's own needs (its home) are kept, and that the run's mark and the recorder's variables are
 * set under the names the variables table gives them.
 */

const SELF = { path: "/opt/seatd/seatd-pipe", leadingArgs: [] };
const FOLDERS = {
  bin: "/run/check/bin",
  work: "/run/check/work",
  config: "/run/check/config",
  wire: "/run/check/wire",
  witness: "/run/check/witness",
};

test("a check's translator carries no seat or session of the person's, and the run's own marks by the table", () => {
  const env = translatorEnvOf(
    checkEnvOf(
      Object.fromEntries([
        ["HOME", "/home/person"],
        ["PATH", "/usr/bin"],
        [SEATD_VARIABLE.seat.current, "person-seat"],
        [SEATD_VARIABLE.seatToken.former[0], "person-token"],
        [SEATD_VARIABLE.root.current, "/srv/seatd"],
        ["CLAUDE_CODE_SESSION_NAME", "person-session"],
      ]),
    ),
    {
      folders: FOLDERS,
      runMark: "run-1",
      self: SELF,
      realAgent: "/opt/agy/agy",
      recordFileVariable: SEATD_VARIABLE.checkRecordWire.current,
      realAgentVariable: SEATD_VARIABLE.checkRecordAgent.current,
    },
  );

  expect(env).toEqual(
    Object.fromEntries([
      ["HOME", "/home/person"],
      ["PATH", "/run/check/bin:/usr/bin"],
      ["CLAUDE_CONFIG_DIR", "/run/check/config"],
      [SEATD_VARIABLE.agentCheckRun.current, "run-1"],
      [SEATD_VARIABLE.checkRecordSelf.current, "/opt/seatd/seatd-pipe"],
      [SEATD_VARIABLE.checkRecordLead.current, ""],
      [SEATD_VARIABLE.checkRecordWire.current, "/run/check/wire"],
      [SEATD_VARIABLE.checkRecordAgent.current, "/opt/agy/agy"],
      [SEATD_VARIABLE.checkInteractionWitness.current, "/run/check/witness"],
    ]),
  );
});
