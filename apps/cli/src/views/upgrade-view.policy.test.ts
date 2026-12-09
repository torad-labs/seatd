import { describe, expect, test } from "bun:test";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { checkBlock, doneBlock, type UpgradeDone } from "./upgrade-view.policy.ts";

/*
 * What a person reads after `seatd upgrade`: what moved from which version to which, where the old build is kept and
 * how to get it back, what became of a copied applet, each daemon unit, and that the holder was left running.
 */

/** Two or more spaces: the gap between a field's label and its value. */
const COLUMN_GAP = /\s{2,}/u;

const DONE: Omit<UpgradeDone, "units"> = {
  kind: "upgraded",
  from: "0.1.0",
  to: "0.2.0",
  folder: "/home/u/.local/lib/seatd",
  previous: "/home/u/.local/lib/seatd/.seatd-previous",
  executableName: "seatd",
  replaced: [
    { name: "libseatd_screen.so", was: "file" },
    { name: "seatd", was: "file" },
    { name: "seatd-holder", was: "file" },
    { name: "seatd-pipe", was: "link", target: "seatd" },
  ],
};

function textOf(done: UpgradeDone): readonly string[] {
  return doneBlock(done, PLAIN_LOOK).map(plainText);
}

describe("an upgrade, as a person reads it", () => {
  test("names the move, the kept build, the copy made a link, each unit, and the holder left running", () => {
    const lines = textOf({
      ...DONE,
      units: [
        { unit: "seatd.service", outcome: "restarted" },
        { unit: "seatd-web.service", outcome: "notActive" },
      ],
    });
    expect(lines[0]).toBe("✓ upgraded seatd 0.1.0 → 0.2.0 in /home/u/.local/lib/seatd");
    expect(lines.slice(1).map((line) => line.trim().split(COLUMN_GAP)[0])).toEqual([
      "kept",
      "links",
      "seatd.service",
      "seatd-web.service",
      "seatd-holder.service",
    ]);
    expect(lines.join("\n")).toContain("seatd upgrade --rollback puts it back");
    expect(lines.join("\n")).toContain(
      "seatd-holder was a copy of a build and is now a link to seatd; the copy is kept",
    );
    expect(lines.at(-1)).toContain(
      "not restarted: it keeps the build it started with, as restarting it ends every seat",
    );
  });

  test("with no systemd, it says the daemon takes the new build at its next start", () => {
    const lines = textOf({ ...DONE, replaced: [], units: undefined });
    expect(lines.at(-1)).toContain(
      "no systemd user manager here: the daemon runs the new build from its next start",
    );
  });

  test("--check says whether to upgrade, and how", () => {
    expect(
      checkBlock({ current: "0.1.0", latest: "0.2.0", isNewer: true }, PLAIN_LOOK).map(plainText),
    ).toEqual(["✓ seatd 0.2.0 is published; this is 0.1.0. seatd upgrade installs it"]);
    expect(
      checkBlock({ current: "0.2.0", latest: "0.2.0", isNewer: false }, PLAIN_LOOK).map(plainText),
    ).toEqual(["✓ seatd 0.2.0 is up to date (latest 0.2.0)"]);
  });
});
