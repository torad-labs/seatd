import { describe, expect, test } from "bun:test";
import { notSeatdHello, startDaemonHint, withRemediation } from "./doctor-remediation.policy.ts";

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

describe("a start command is named only for a service that is installed", () => {
  const socketFailed = { name: "socket", status: "fail", detail: "no socket" } as const;
  const holderFailed = { name: "holder", status: "fail", detail: "no holder" } as const;
  const holderWarned = { name: "holder", status: "warn", detail: "no holder" } as const;
  const neither = { isHolderInstalled: false, isDaemonInstalled: false };
  const both = { isHolderInstalled: true, isDaemonInstalled: true };

  test("on a Mac with neither launch agent, says the service is not installed and names no plist", () => {
    for (const check of [socketFailed, holderFailed]) {
      const { remediation } = withRemediation(check, "darwin", { installed: neither });

      expect(remediation).toStartWith(
        "the seatd service is not installed here (missing: seatd-holder, seatd); install it as docs/deployment.md says",
      );
      expect(remediation).not.toContain("launchctl");
      expect(remediation).not.toContain(".plist");
    }
  });

  test("on Linux with neither unit, says the same and names no systemctl command", () => {
    for (const check of [socketFailed, holderFailed]) {
      const { remediation } = withRemediation(check, "linux", { installed: neither });

      expect(remediation).toContain("the seatd service is not installed here (missing: seatd-holder, seatd)");
      expect(remediation).not.toContain("systemctl");
    }
  });

  test("a daemon answering with no holder's agent warns that the holder is not installed", () => {
    const daemonOnly = { isHolderInstalled: false, isDaemonInstalled: true };
    const { remediation } = withRemediation(holderWarned, "darwin", { installed: daemonOnly });

    expect(remediation).toContain("the seatd service is not installed here (missing: seatd-holder)");
    expect(remediation).not.toContain("launchctl");
  });

  test("with both installed, or when doctor could not tell, the start commands are as they were", () => {
    for (const platform of ["darwin", "linux"] as const) {
      for (const check of [socketFailed, holderFailed, holderWarned]) {
        const unknown = withRemediation(check, platform).remediation;

        expect(withRemediation(check, platform, { installed: both }).remediation).toBe(unknown);
        expect(unknown).not.toContain("not installed");
      }
    }
  });
});

describe("a hello from a daemon that is not seatd", () => {
  test("names the root and its socket, and keeps its own next step on every platform", () => {
    const hello = notSeatdHello({
      root: "/r",
      socketPath: "/r/seatd.sock",
      reason: "reply has no protocolVersion",
    });

    expect(hello.detail).toBe(
      "a daemon that is not seatd (or not one speaking protocol 1) answers on this root's socket, " +
        "/r/seatd.sock in /r: reply has no protocolVersion",
    );
    for (const platform of ["darwin", "linux", undefined] as const) {
      const neither = { isHolderInstalled: false, isDaemonInstalled: false };
      expect(withRemediation(hello, platform, { installed: neither }).remediation).toBe(hello.remediation);
    }
    expect(hello.remediation).toContain("docs/deployment.md");
    expect(hello.remediation).not.toContain("check that the socket belongs to a seatd daemon");
  });
});
