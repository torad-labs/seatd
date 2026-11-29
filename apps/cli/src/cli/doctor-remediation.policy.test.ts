import { describe, expect, test } from "bun:test";
import { startDaemonHint, withRemediation } from "./doctor-remediation.policy.ts";

describe("the next step when no daemon answers", () => {
  test("on a Mac bootstraps both agents by their full plist paths, the holder first", () => {
    expect(startDaemonHint("darwin")).toBe(
      "start seatd-holder, then seatd-daemon (launchctl bootstrap gui/$(id -u) " +
        "~/Library/LaunchAgents/ai.torad.seatd-holder.plist && launchctl bootstrap gui/$(id -u) " +
        "~/Library/LaunchAgents/ai.torad.seatd.plist), or run 'seatd doctor' to see what is missing",
    );
  });

  test("on Linux enables both user units", () => {
    expect(startDaemonHint("linux")).toBe(
      "start seatd-holder, then seatd-daemon (systemctl --user enable --now seatd-holder seatd), " +
        "or run 'seatd doctor' to see what is missing",
    );
  });

  test("anywhere else names the order to start them by hand", () => {
    expect(startDaemonHint(undefined)).toBe(
      "start seatd-holder, then seatd-daemon, or run 'seatd doctor' to see what is missing",
    );
  });
});

describe("doctor's socket remediation", () => {
  test("on a Mac names both bootstrap commands, as the hint does", () => {
    const check = withRemediation({ name: "socket", status: "fail", detail: "no socket" }, "darwin");

    expect(check.remediation).toContain("~/Library/LaunchAgents/ai.torad.seatd-holder.plist && ");
    expect(check.remediation).toContain("~/Library/LaunchAgents/ai.torad.seatd.plist");
  });

  test("a check that passed carries none", () => {
    expect(
      withRemediation({ name: "socket", status: "ok", detail: "/r/seatd.sock" }, "linux").remediation,
    ).toBe(undefined);
  });
});
