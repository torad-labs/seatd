import { expect, test } from "bun:test";
import { rosettaCheck } from "./doctor-rosetta.policy.ts";

/* What doctor says of an Intel seatd on Apple silicon: what is translated, and the steps that move each to the native build. */

const RESTART = "launchctl kickstart -k gui/501/ai.torad.seatd";

test("nothing translated says nothing", () => {
  expect(rosettaCheck({ own: undefined, running: 0 }, RESTART)).toBeUndefined();
});

test("an installed Intel seatd warns and names seatd upgrade, then the daemon's restart where programs run", () => {
  const alone = rosettaCheck({ own: "built", running: 0 }, RESTART);
  expect(alone).toMatchObject({ name: "rosetta", status: "warn" });
  expect(alone?.detail).toEndWith("Rosetta 2 translates seatd: this seatd is an Intel build");
  expect(alone?.remediation).toBe("run seatd upgrade, which installs the Apple silicon build");

  const both = rosettaCheck({ own: "built", running: 2 }, RESTART);
  expect(both?.detail).toContain("this seatd is an Intel build; 2 running seatd programs are Intel ones");
  expect(both?.remediation).toStartWith("run seatd upgrade, which installs the Apple silicon build; then ");
  expect(both?.remediation).toContain(RESTART);
});

test("programs still running after the upgrade warn alone, and the step says what a holder's restart ends", () => {
  const left = rosettaCheck({ own: undefined, running: 1 }, RESTART);
  expect(left?.detail).toContain("1 running seatd program is an Intel one");
  expect(left?.detail).not.toContain("this seatd");
  expect(left?.remediation).not.toContain("seatd upgrade");
  expect(left?.remediation).toContain("restarting the holder ends every seat it holds");
});

test("a run from source is told of the Bun it runs on, as an upgrade cannot change it", () => {
  expect(rosettaCheck({ own: "source", running: 0 }, RESTART)?.remediation).toBe(
    "run it with the Apple silicon Bun",
  );
});
