import type { HostPlatform } from "@seatd/host/host-platform";
import type { DoctorCheck } from "./doctor.policy.ts";

/*
 * What a new user does about each doctor check that failed or warned, as the commands README.md's "Install and start"
 * gives them: systemd's user units on Linux, launchd's agents on a Mac, and the two programs by hand anywhere else.
 * The holder comes first, since the daemon waits only 10 s for its socket and then stops.
 */

const LAUNCH_AGENTS = "~/Library/LaunchAgents";
const BOOTSTRAP = "launchctl bootstrap gui/$(id -u)";

/** How each platform starts the holder, the daemon, and both in order. */
interface StartCommands {
  readonly holder: string;
  /** Both in order, as one command line; undefined where they are started by hand. */
  readonly both: string | undefined;
  readonly reload: string;
  readonly log: string;
}

const LINUX: StartCommands = {
  holder: "systemctl --user enable --now seatd-holder",
  both: "systemctl --user enable --now seatd-holder seatd",
  reload: "systemctl --user kill -s HUP seatd",
  log: "journalctl --user -u seatd",
};

const DARWIN: StartCommands = {
  holder: `${BOOTSTRAP} ${LAUNCH_AGENTS}/ai.torad.seatd-holder.plist`,
  both:
    `${BOOTSTRAP} ${LAUNCH_AGENTS}/ai.torad.seatd-holder.plist && ` +
    `${BOOTSTRAP} ${LAUNCH_AGENTS}/ai.torad.seatd.plist`,
  reload: "launchctl kill HUP gui/$(id -u)/ai.torad.seatd",
  log: "daemon.log in its root folder",
};

const BY_HAND: StartCommands = {
  holder: "run seatd-holder",
  both: undefined,
  reload: "send SIGHUP to seatd-daemon",
  log: "its standard error",
};

function commandsOf(platform: HostPlatform | undefined): StartCommands {
  if (platform === "linux") {
    return LINUX;
  }
  if (platform === "darwin") {
    return DARWIN;
  }
  return BY_HAND;
}

/** What to do about a failed check, by its name. */
function failRemediation(name: DoctorCheck["name"], start: StartCommands): string {
  switch (name) {
    case "socket":
      return `start the daemon, holder first: ${start.both ?? "run seatd-holder, then seatd-daemon"}; or pass --root the folder it runs in`;
    case "token":
      return "start the daemon, which writes host.token; run as the user it runs as, or set SEATD_SEAT_TOKEN to a seat's token";
    case "hello":
      return `check that the socket belongs to a seatd daemon, and read its log: ${start.log}`;
    case "capabilities":
      return "update the daemon: this CLI needs a newer one; install seatd-daemon from the same release and restart it";
    case "profiles":
      return `fix the JSON or field error in harness-profiles.json, then reload it: ${start.reload}`;
    case "holder":
      return `start the terminal holder before the daemon: ${start.holder}`;
    default:
      return USER_BUS_REMEDIATION;
  }
}

/** Where a seat's scope is started from, said when this shell cannot reach the user's systemd. */
const USER_BUS_REMEDIATION =
  "the daemon starts seats in systemd user scopes from its own environment, so this matters only if `seatd start` " +
  "fails: run seatd from a login session or its user unit; on a host nobody logs in to, run " +
  "`loginctl enable-linger $USER` and set XDG_RUNTIME_DIR=/run/user/$(id -u), or run the daemon with " +
  "SEATD_ALLOW_UNCAPPED=1 for seats without caps";

/** What to do about a check that passed with a warning. Only the holder and systemd warn. */
function warnRemediation(check: DoctorCheck, start: StartCommands): string {
  if (check.name === "holder") {
    return (
      "without its holder the daemon stops within 10 s unless it runs with SEATD_TERMINAL_HOLDER=off; " +
      `start it so seats survive a daemon restart: ${start.holder}`
    );
  }
  if (check.detail.startsWith("systemd-run is not installed")) {
    return "install systemd-run (the systemd package), or run the daemon with SEATD_ALLOW_UNCAPPED=1 for seats without caps";
  }
  return USER_BUS_REMEDIATION;
}

/** The check with what a new user does about it on `platform`, when it failed or warned. */
export function withRemediation(check: DoctorCheck, platform: HostPlatform | undefined): DoctorCheck {
  const start = commandsOf(platform);
  if (check.status === "fail") {
    return { ...check, remediation: failRemediation(check.name, start) };
  }
  if (check.status === "warn") {
    return { ...check, remediation: warnRemediation(check, start) };
  }
  return check;
}

/**
 * The next step when no daemon answers a command: the holder starts first, since the daemon waits only 10 s for its
 * socket, then the daemon, with the platform's command for both; or doctor names the part that is missing.
 */
export function startDaemonHint(platform: HostPlatform | undefined): string {
  const { both } = commandsOf(platform);
  if (both === undefined) {
    return "start seatd-holder, then seatd-daemon, or run 'seatd doctor' to see what is missing";
  }
  return `start seatd-holder, then seatd-daemon (${both}), or run 'seatd doctor' to see what is missing`;
}
