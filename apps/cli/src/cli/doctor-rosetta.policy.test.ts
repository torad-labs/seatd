import { expect, test } from "bun:test";
import { rosettaCheck } from "./doctor-rosetta.policy.ts";

/* What doctor says of an Intel seatd on Apple silicon: what is translated, and the steps that move each to the native build. */

const RESTART = "launchctl kickstart -k gui/501/ai.torad.seatd";
const DAEMON = 501;
const HOLDER = 502;

test("after a native upgrade, the warning follows the remaining Intel processes until the last one exits", () => {
  const alone = rosettaCheck({ own: "installed", running: [] }, RESTART);
  expect(alone).toMatchObject({ name: "rosetta", status: "warn" });
  expect(alone?.detail).toEndWith("Rosetta 2 translates seatd: this seatd is an Intel build");
  expect(alone?.remediation).toStartWith("run seatd upgrade");
  expect(alone?.remediation).not.toContain(RESTART);
  // An Intel executable outside our installation cannot be replaced by upgrade.
  for (const own of ["managed", "loose", "source"] as const) {
    expect(rosettaCheck({ own, running: [] }, RESTART)?.remediation, own).not.toContain("seatd upgrade");
  }

  const both = rosettaCheck({ own: "installed", running: [DAEMON, HOLDER] }, RESTART);
  expect(both?.detail).toContain(
    "this seatd is an Intel build; 2 running seatd programs are Intel ones (pids 501, 502)",
  );
  expect(both?.remediation).toStartWith("run seatd upgrade");
  expect(both?.remediation).toContain(
    `; then restart the daemon, which ends no seat while the holder runs: ${RESTART}`,
  );
  const left = rosettaCheck({ own: undefined, running: [HOLDER] }, RESTART);
  expect(left?.detail).toContain("1 running seatd program is an Intel one (pid 502)");
  expect(left?.detail).not.toContain("this seatd");
  expect(left?.remediation).not.toContain("seatd upgrade");
  expect(left?.remediation).toContain(
    "terminal seats, new ones included, still run as Intel until the holder restarts too, which ends every seat it holds",
  );
  expect(rosettaCheck({ own: undefined, running: [] }, RESTART)).toBeUndefined();
});
