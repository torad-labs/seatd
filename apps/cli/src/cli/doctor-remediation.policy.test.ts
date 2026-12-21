import { describe, expect, test } from "bun:test";
import {
  notSeatdHello,
  otherVersionHello,
  startDaemonHint,
  withRemediation,
} from "./doctor-remediation.policy.ts";

/** Both of seatd's services, found where the platform keeps them. */
const INSTALLED = { isHolderInstalled: true, isDaemonInstalled: true };

describe("the next step when no daemon answers", () => {
  test("on a Mac whose agents were both found bootstraps them by their full plist paths, the holder first", () => {
    expect(startDaemonHint("darwin", INSTALLED)).toBe(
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

  test("on a Mac whose launch agents are not installed says to install them, naming the ones missing", () => {
    expect(startDaemonHint("darwin", { isHolderInstalled: false, isDaemonInstalled: false })).toBe(
      "the seatd service is not installed here (missing: seatd-holder, seatd); install it as docs/deployment.md " +
        "says, holder first; or run 'seatd doctor' to see what is missing",
    );
    expect(startDaemonHint("darwin", { isHolderInstalled: true, isDaemonInstalled: false })).toContain(
      "(missing: seatd);",
    );
  });

  test("on a Mac whose agents could not be looked for names no agent", () => {
    expect(startDaemonHint("darwin")).toBe(
      "start seatd-holder, then seatd-daemon, or run 'seatd doctor' to see what is missing",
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

const socketFailed = { name: "socket", status: "fail", detail: "no socket" } as const;
const holderFailed = { name: "holder", status: "fail", detail: "no holder" } as const;
const holderWarned = { name: "holder", status: "warn", detail: "no holder" } as const;
const neither = { isHolderInstalled: false, isDaemonInstalled: false };
const both = { isHolderInstalled: true, isDaemonInstalled: true };

describe("a start command is named only for a service that is installed", () => {
  test("on a Mac with neither launch agent, says the service is not installed and names no plist", () => {
    for (const check of [socketFailed, holderFailed]) {
      const { remediation } = withRemediation(check, "darwin", { installed: neither });

      expect(remediation).not.toContain("launchctl");
      expect(remediation).not.toContain(".plist");
    }
    expect(withRemediation(socketFailed, "darwin", { installed: neither }).remediation).toBe(
      "the seatd service is not installed here (missing: seatd-holder, seatd); install it as docs/deployment.md " +
        "says, holder first; or pass --root the folder a running daemon uses",
    );
    expect(withRemediation(holderFailed, "darwin", { installed: neither }).remediation).toBe(
      "start the terminal holder before the daemon; its service is not installed here: install it as " +
        "docs/deployment.md says, or run seatd-holder",
    );
  });

  test("on Linux with neither unit, says the same and names no systemctl command", () => {
    for (const check of [socketFailed, holderFailed]) {
      const { remediation } = withRemediation(check, "linux", { installed: neither });

      expect(remediation).toContain("not installed here");
      expect(remediation).not.toContain("systemctl");
    }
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

describe("the holder's step", () => {
  test("a daemon answering with no holder's agent says to start the holder, and that its service is not installed", () => {
    const daemonOnly = { isHolderInstalled: false, isDaemonInstalled: true };
    const { remediation } = withRemediation(holderWarned, "darwin", { installed: daemonOnly });

    expect(remediation).toBe(
      "without its holder the daemon stops within 10 s unless it runs with SEATD_TERMINAL_HOLDER=off; start it so " +
        "seats survive a daemon restart; its service is not installed here: install it as docs/deployment.md " +
        "says, or run seatd-holder",
    );
  });

  test("the holder's step looks only at the holder's service: with it installed, it still starts the holder", () => {
    const holderOnly = { isHolderInstalled: true, isDaemonInstalled: false };
    for (const platform of ["darwin", "linux"] as const) {
      const { remediation } = withRemediation(holderFailed, platform, { installed: holderOnly });

      expect(remediation).toBe(withRemediation(holderFailed, platform).remediation);
      expect(remediation).toStartWith("start the terminal holder before the daemon: ");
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
      "a daemon that is not seatd answers on this root's socket, " +
        "/r/seatd.sock in /r: reply has no protocolVersion",
    );
    for (const platform of ["darwin", "linux", undefined] as const) {
      expect(withRemediation(hello, platform, { installed: neither }).remediation).toBe(hello.remediation);
    }
    expect(hello.remediation).toContain("docs/deployment.md");
    expect(hello.remediation).not.toContain("check that the socket belongs to a seatd daemon");
  });
});

describe("a hello from a seatd daemon of another protocol version", () => {
  test("keeps the version, says the two releases differ, and installs both from one", () => {
    const hello = otherVersionHello({ protocolVersion: 2, reason: "unsupported protocol version: 2" });

    expect(hello.detail).toBe(
      "PROTOCOL: unsupported protocol version: 2; the daemon speaks protocol 2 and this CLI speaks protocol 1",
    );
    expect(hello.remediation).toContain("install seatd and seatd-daemon from the same release");
    expect(hello.remediation).not.toContain("not seatd");
    expect(hello.remediation).not.toContain("retire");
  });
});
