import { describe, expect, test } from "bun:test";
import {
  notSeatdHello,
  otherVersionHello,
  startDaemonHint,
  withRemediation,
} from "./doctor-remediation.policy.ts";

/** Both of seatd's services, found where the platform keeps them. */
const INSTALLED = { isHolderInstalled: true, isDaemonInstalled: true };

const BOOTSTRAP = "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.torad";
const START = "start seatd-holder, then seatd-daemon";
const NEXT = "or run 'seatd doctor' to see what is missing";

test("the hint and doctor give the same holder-first command, and the hint names missing Mac agents instead", () => {
  for (const [platform, command] of [
    ["darwin", `${BOOTSTRAP}.seatd-holder.plist && ${BOOTSTRAP}.seatd.plist`],
    ["linux", "systemctl --user enable --now seatd-holder seatd"],
  ] as const) {
    expect(startDaemonHint(platform, INSTALLED), platform).toBe(`${START} (${command}), ${NEXT}`);
    const socket = { name: "socket", detail: "/r/seatd.sock" } as const;
    expect(withRemediation({ ...socket, status: "fail" }, platform).remediation, platform).toContain(command);
    expect(withRemediation({ ...socket, status: "ok" }, platform).remediation, platform).toBeUndefined();
  }
  // Where nobody looked for the services, Linux still names its units and a Mac names no agent.
  expect(startDaemonHint("linux")).toBe(startDaemonHint("linux", INSTALLED));
  expect(startDaemonHint("darwin")).toBe(`${START}, ${NEXT}`);
  expect(startDaemonHint(undefined)).toBe(`${START}, ${NEXT}`);
  expect(startDaemonHint("darwin", { isHolderInstalled: false, isDaemonInstalled: false })).toBe(
    "the seatd service is not installed here (missing: seatd-holder, seatd); install it as docs/deployment.md " +
      "says, holder first; or run 'seatd doctor' to see what is missing",
  );
  expect(startDaemonHint("darwin", { isHolderInstalled: true, isDaemonInstalled: false })).toContain(
    "(missing: seatd);",
  );
});

const socketFailed = { name: "socket", status: "fail", detail: "no socket" } as const;
const holderFailed = { name: "holder", status: "fail", detail: "no holder" } as const;
const holderWarned = { name: "holder", status: "warn", detail: "no holder" } as const;
const neither = { isHolderInstalled: false, isDaemonInstalled: false };

describe("a start command is named only for a service that is installed", () => {
  test("a missing service gets installation instructions, never a command to start that service", () => {
    for (const platform of ["darwin", "linux"] as const) {
      for (const check of [socketFailed, holderFailed]) {
        const { remediation } = withRemediation(check, platform, { installed: neither });
        const label = `${platform} ${check.name}`;
        expect(remediation, label).toContain("not installed here");
        expect(remediation, label).not.toContain("launchctl");
        expect(remediation, label).not.toContain(".plist");
        expect(remediation, label).not.toContain("systemctl");
      }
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

  test("with both installed, or when doctor could not tell, the start commands are as they were", () => {
    for (const platform of ["darwin", "linux"] as const) {
      for (const check of [socketFailed, holderFailed, holderWarned]) {
        const label = `${platform} ${check.name} ${check.status}`;
        const unknown = withRemediation(check, platform).remediation;
        expect(withRemediation(check, platform, { installed: INSTALLED }).remediation, label).toBe(unknown);
        expect(unknown, label).not.toContain("not installed");
      }
    }
  });
});

test("the holder's step uses its own installation status even when the daemon's is different", () => {
  const daemonOnly = { isHolderInstalled: false, isDaemonInstalled: true };
  const warning = withRemediation(holderWarned, "darwin", { installed: daemonOnly });

  expect(warning.remediation).toBe(
    "without its holder the daemon stops within 10 s unless it runs with SEATD_TERMINAL_HOLDER=off; start it so " +
      "seats survive a daemon restart; its service is not installed here: install it as docs/deployment.md " +
      "says, or run seatd-holder",
  );
  const holderOnly = { isHolderInstalled: true, isDaemonInstalled: false };
  for (const platform of ["darwin", "linux"] as const) {
    const { remediation } = withRemediation(holderFailed, platform, { installed: holderOnly });

    expect(remediation).toBe(withRemediation(holderFailed, platform).remediation);
    expect(remediation).toStartWith("start the terminal holder before the daemon: ");
  }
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
