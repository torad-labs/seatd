import { expect, test } from "bun:test";
import { rosettaCheck } from "./doctor-rosetta.policy.ts";

/* What doctor says of an Intel seatd on Apple silicon: what is translated, and the steps that move each to the native build. */

const RESTART = "launchctl kickstart -k gui/501/ai.torad.seatd";
const DAEMON = 501;
const HOLDER = 502;

test("nothing translated says nothing", () => {
  expect(rosettaCheck({ own: undefined, running: [] }, RESTART)).toBeUndefined();
});

test("an installed Intel seatd warns and names seatd upgrade, then the daemon's restart where programs run", () => {
  const alone = rosettaCheck({ own: "installed", running: [] }, RESTART);
  expect(alone).toMatchObject({ name: "rosetta", status: "warn" });
  expect(alone?.detail).toEndWith("Rosetta 2 translates seatd: this seatd is an Intel build");
  expect(alone?.remediation).toStartWith("run seatd upgrade");
  expect(alone?.remediation).not.toContain(RESTART);

  const both = rosettaCheck({ own: "installed", running: [DAEMON, HOLDER] }, RESTART);
  expect(both?.detail).toContain(
    "this seatd is an Intel build; 2 running seatd programs are Intel ones (pids 501, 502)",
  );
  expect(both?.remediation).toStartWith("run seatd upgrade");
  expect(both?.remediation).toContain(
    `; then restart the daemon, which ends no seat while the holder runs: ${RESTART}`,
  );
});

test("programs still running after the upgrade are named, and new seats stay Intel until the holder restarts", () => {
  const left = rosettaCheck({ own: undefined, running: [HOLDER] }, RESTART);
  expect(left?.detail).toContain("1 running seatd program is an Intel one (pid 502)");
  expect(left?.detail).not.toContain("this seatd");
  expect(left?.remediation).not.toContain("seatd upgrade");
  expect(left?.remediation).toContain(
    "terminal seats, new ones included, still run as Intel until the holder restarts too, which ends every seat it holds",
  );
});

test.each(["managed", "loose", "source"] as const)(
  "a seatd that seatd upgrade would not change is not sent to it: %s",
  (own) => {
    expect(rosettaCheck({ own, running: [] }, RESTART)?.remediation).not.toContain("seatd upgrade");
  },
);
