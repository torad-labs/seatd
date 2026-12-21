import type { HostPlatform } from "@seatd/host/host-platform";
import { PROTOCOL_VERSION_1 } from "@seatd/protocol/protocol-version";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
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
  /** Restarts the daemon alone, which ends no seat while the holder runs. */
  readonly restart: string;
  readonly log: string;
}

const LINUX: StartCommands = {
  holder: "systemctl --user enable --now seatd-holder",
  both: "systemctl --user enable --now seatd-holder seatd",
  reload: "systemctl --user kill -s HUP seatd",
  restart: "systemctl --user restart seatd",
  log: "journalctl --user -u seatd",
};

/** The files each platform's service manager starts the holder and the daemon from, which doctor looks for. */
const SERVICE_FILES = {
  linux: { holder: "seatd-holder.service", daemon: "seatd.service" },
  darwin: { holder: "ai.torad.seatd-holder.plist", daemon: "ai.torad.seatd.plist" },
} as const;

const DARWIN: StartCommands = {
  holder: `${BOOTSTRAP} ${LAUNCH_AGENTS}/${SERVICE_FILES.darwin.holder}`,
  both:
    `${BOOTSTRAP} ${LAUNCH_AGENTS}/${SERVICE_FILES.darwin.holder} && ` +
    `${BOOTSTRAP} ${LAUNCH_AGENTS}/${SERVICE_FILES.darwin.daemon}`,
  reload: "launchctl kill HUP gui/$(id -u)/ai.torad.seatd",
  restart: "launchctl kickstart -k gui/$(id -u)/ai.torad.seatd",
  log: "daemon.log in its root folder",
};

const BY_HAND: StartCommands = {
  holder: "run seatd-holder",
  both: undefined,
  reload: "send SIGHUP to seatd-daemon",
  restart: "stop seatd-daemon and run it again",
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

/**
 * Which of the two services doctor found installed for the service manager: the holder's and the daemon's unit on
 * Linux, launch agent on a Mac. Undefined where doctor could not tell, which leaves the start commands as they are.
 */
interface InstalledServices {
  readonly isHolderInstalled: boolean;
  readonly isDaemonInstalled: boolean;
}

/** The services the start commands need that are not installed, by the names `seatd doctor` reports. */
function missingServices(installed: InstalledServices | undefined): readonly string[] {
  const missing: string[] = [];
  if (installed?.isHolderInstalled === false) {
    missing.push("seatd-holder");
  }
  if (installed?.isDaemonInstalled === false) {
    missing.push("seatd");
  }
  return missing;
}

/** Said in place of a start command that would name a unit or agent that is not there. */
function notInstalled(missing: readonly string[]): string {
  return `the seatd service is not installed here (missing: ${missing.join(", ")}); install it as docs/deployment.md says`;
}

/** Said for the holder in place of a start command when its service is not installed. */
const HOLDER_NOT_INSTALLED =
  "its service is not installed here: install it as docs/deployment.md says, or run seatd-holder";

/** What to do about a failed check, by its name. */
function failRemediation(
  name: DoctorCheck["name"],
  start: StartCommands,
  missing: readonly string[],
): string {
  if (missing.length > 0 && name === "socket") {
    return `${notInstalled(missing)}, holder first; or pass --root the folder a running daemon uses`;
  }
  if (missing.includes("seatd-holder") && name === "holder") {
    return `start the terminal holder before the daemon; ${HOLDER_NOT_INSTALLED}`;
  }
  switch (name) {
    case "socket":
      return `start the daemon, holder first: ${start.both ?? "run seatd-holder, then seatd-daemon"}; or pass --root the folder it runs in`;
    case "token":
      return `start the daemon, which writes host.token; run as the user it runs as, or set ${SEATD_VARIABLE.seatToken.current} to a seat's token`;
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
  `${SEATD_VARIABLE.allowUncapped.current}=1 for seats without caps`;

/** What to do about a check that passed with a warning. Only the holder and systemd warn. */
function warnRemediation(check: DoctorCheck, start: StartCommands, missing: readonly string[]): string {
  if (check.name === "holder") {
    const unstarted = `without its holder the daemon stops within 10 s unless it runs with ${SEATD_VARIABLE.terminalHolder.current}=off; `;
    if (missing.includes("seatd-holder")) {
      return `${unstarted}start it so seats survive a daemon restart; ${HOLDER_NOT_INSTALLED}`;
    }
    return `${unstarted}start it so seats survive a daemon restart: ${start.holder}`;
  }
  if (check.detail.startsWith("systemd-run is not installed")) {
    return `install systemd-run (the systemd package), or run the daemon with ${SEATD_VARIABLE.allowUncapped.current}=1 for seats without caps`;
  }
  return USER_BUS_REMEDIATION;
}

/**
 * The check with what a new user does about it on `platform`, when it failed or warned. A start command is given
 * only for a service `options.installed` does not say is missing, so no command names a unit or an agent that is not
 * there. A check that already carries its next step keeps it.
 */
export function withRemediation(
  check: DoctorCheck,
  platform: HostPlatform | undefined,
  options: { readonly installed?: InstalledServices | undefined } = {},
): DoctorCheck {
  const start = commandsOf(platform);
  const missing = missingServices(options.installed);
  if (check.status === "fail") {
    return { ...check, remediation: check.remediation ?? failRemediation(check.name, start, missing) };
  }
  if (check.status === "warn") {
    return { ...check, remediation: check.remediation ?? warnRemediation(check, start, missing) };
  }
  return check;
}

/**
 * The hello when what answers on the root's socket is not a seatd daemon speaking protocol 1: it answered, but not
 * with seatd's hello. Starting seatd's service on this root would not help, since its daemon refuses a socket another
 * program answers on, so the step names a root of seatd's own as the way past it.
 */
export function notSeatdHello(input: {
  readonly root: string;
  readonly socketPath: string;
  readonly reason: string;
}): DoctorCheck {
  return {
    name: "hello",
    status: "fail",
    detail: `a daemon that is not seatd answers on this root's socket, ${input.socketPath} in ${input.root}: ${input.reason}`,
    remediation:
      "seatd cannot use this root while another program answers on its socket: give seatd a root of its own " +
      `(set ${SEATD_VARIABLE.root.current} alike for the services and your shell), or retire that program; then install or start the ` +
      "seatd service as docs/deployment.md says",
  };
}

/**
 * The hello when a seatd daemon answers with a protocol version this CLI does not speak: the two come from different
 * releases, so the step installs both from one.
 */
export function otherVersionHello(input: {
  readonly protocolVersion: number;
  readonly reason: string;
}): DoctorCheck {
  return {
    name: "hello",
    status: "fail",
    detail: `PROTOCOL: ${input.reason}; the daemon speaks protocol ${input.protocolVersion} and this CLI speaks protocol ${PROTOCOL_VERSION_1}`,
    remediation:
      "the CLI and the daemon come from different releases: install seatd and seatd-daemon from the same release, " +
      "then restart the daemon",
  };
}

/**
 * The next step when no daemon answers a command: the holder starts first, since the daemon waits only 10 s for its
 * socket, then the daemon, with the platform's command for both; or doctor names the part that is missing. Where
 * `installed` says a service is missing, it says to install it in place of a command that would name a unit or an
 * agent that is not there (#157). A Mac's agents are named only once both were found: without an absolute HOME they
 * could not be looked for, and the hint then names the order alone.
 */
export function startDaemonHint(platform: HostPlatform | undefined, installed?: InstalledServices): string {
  const missing = missingServices(installed);
  if (missing.length > 0) {
    return `${notInstalled(missing)}, holder first; or run 'seatd doctor' to see what is missing`;
  }
  const { both } = commandsOf(platform);
  if (both === undefined || (platform === "darwin" && installed === undefined)) {
    return "start seatd-holder, then seatd-daemon, or run 'seatd doctor' to see what is missing";
  }
  return `start seatd-holder, then seatd-daemon (${both}), or run 'seatd doctor' to see what is missing`;
}

/** The command that restarts the daemon alone on `platform`, as the build check's next step gives it. */
export function restartDaemonCommand(platform: HostPlatform | undefined): string {
  return commandsOf(platform).restart;
}

export type { InstalledServices };
export { SERVICE_FILES };
