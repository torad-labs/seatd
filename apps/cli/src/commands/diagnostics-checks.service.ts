import type { HelloMismatch } from "@seatd/client/client-failure";
import { socketPathIn } from "@seatd/client/fleet-connection";
import { chooseTokenSource, describeTokenSource } from "@seatd/client/fleet-root";
import { fileErrorCause, isMissingFile, resolveRuntimeRoot } from "@seatd/client/root-finder";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { err, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE, type RootRefusal } from "@seatd/protocol/root-folder";
import { describeVariableConflict } from "@seatd/protocol/variable-names";
import { daemonSocket } from "../adapters/host-files/daemon-address.adapter.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import { CLI_BUILD } from "../cli/cli-version.ts";
import { type DoctorCheck, type DoctorStatus, missingCapabilities } from "../cli/doctor.policy.ts";
import { buildCheck, type HeardBuilds } from "../cli/doctor-build.policy.ts";
import {
  type InstalledServices,
  notSeatdHello,
  otherVersionHello,
  restartDaemonCommand,
  withRemediation,
} from "../cli/doctor-remediation.policy.ts";
import { rosettaCheck, type Translated } from "../cli/doctor-rosetta.policy.ts";
import { failureOf, rootFailureOf } from "../cli/exit-codes.policy.ts";
import { findToken } from "../cli/fleet-connection.adapter.ts";
import { hostPlatform } from "../composition/platform.ts";
import { installedOf } from "../upgrade/installed-folder.service.ts";
import { daemonBuildsOf } from "./daemon-builds.service.ts";
import { holderAnswers, installedServices, translatedHere, userBus } from "./diagnostics-host.adapter.ts";
import { agentCheckLines } from "./doctor-agents.adapter.ts";
import { daemonProfilesCheck, offlineProfilesCheck } from "./doctor-profiles.service.ts";

/*
 * `seatd doctor`'s checks, in order: socket, token, hello, capabilities and profiles, then the terminal holder and the
 * user's systemd, which a seat needs to start, then what the `seatd-pipe` installed beside `seatd` knows of its agent
 * checks. Whether the daemon is this seatd's build comes before the agent lines. A check that needs an earlier one that failed is skipped, and
 * each check that failed or warned carries what a new user does about it (doctor-remediation.policy.ts).
 */

/** The terminal holder's socket in the root (docs/architecture.md section 4). */
const HOLDER_SOCKET = "holder.sock";

function check(name: DoctorCheck["name"], status: DoctorStatus, detail: string): DoctorCheck {
  return { name, status, detail };
}

/** Why a socket at `socketPath` cannot be looked at: nothing is there, or the system said what is wrong. */
function socketUnreadableReason(error: unknown, socketPath: string): string {
  if (isMissingFile(error)) {
    return `no socket at ${socketPath}; is the daemon running?`;
  }
  return `the socket at ${socketPath} cannot be checked: ${fileErrorCause(error)}`;
}

/** What is at `socketPath`: a socket, something else, or why nothing can be said. */
async function socketAt(socketPath: string): Promise<Result<true, string>> {
  try {
    const stats = await Bun.file(socketPath).stat();
    if (stats.isSocket()) {
      return { ok: true, value: true };
    }
    return err(`${socketPath} exists but is not a socket`);
  } catch (error) {
    return err(socketUnreadableReason(error, socketPath));
  }
}

/**
 * Whether the root's socket is one the daemon could be listening on, and if not, why. Only a path with
 * nothing at it is "no socket"; a path that cannot be looked at says what the system said. A root that
 * cannot be placed fails here, with what to fix.
 */
function addressFor(root: Result<string, string>): Result<string, string> {
  if (!root.ok) {
    return root;
  }
  const address = daemonSocket(root.value);
  if (!address.ok) {
    return err(socketUnreadableReason(address.error, socketPathIn(root.value)));
  }
  return address;
}

async function socketCheck(address: Result<string, string>): Promise<DoctorCheck> {
  if (!address.ok) {
    return check("socket", "fail", address.error);
  }
  const socketPath = address.value;
  const found = await socketAt(socketPath);
  if (found.ok) {
    return check("socket", "ok", socketPath);
  }
  return check("socket", "fail", found.error);
}

/** The token check, and the token itself when it resolved, so the handshake does not read it a second time. */
interface TokenReading {
  readonly check: DoctorCheck;
  readonly token: string | undefined;
}

/** Whether a token resolves. It names where the token came from, never what it is. */
async function readTokenFor(env: Environment, root: Result<string, string>): Promise<TokenReading> {
  if (!root.ok) {
    return { check: check("token", "skipped", "needs the root"), token: undefined };
  }
  const chosen = chooseTokenSource({ env, root: root.value, mode: "command" });
  if (!chosen.ok) {
    return { check: check("token", "fail", describeVariableConflict(chosen.error)), token: undefined };
  }
  const found = await findToken(chosen.value);
  if (!found.ok) {
    return { check: check("token", "fail", found.error.reason), token: undefined };
  }
  if (found.value === undefined) {
    const missing = `no host token at ${pathInRoot(root.value, ROOT_FILE.hostToken)}`;
    return { check: check("token", "fail", missing), token: undefined };
  }
  return { check: check("token", "ok", describeTokenSource(chosen.value)), token: found.value };
}

/** The capabilities check: whether the daemon advertised every capability the CLI needs. */
function capabilitiesCheck(advertised: readonly string[]): DoctorCheck {
  const missing = missingCapabilities(advertised);
  if (missing.length === 0) {
    return check("capabilities", "ok", `${advertised.length} advertised, every required one present`);
  }
  return check("capabilities", "fail", `missing ${missing.join(", ")}`);
}

/**
 * The handshake, the capabilities it advertised, the daemon's verdict on its profiles when it gives one, and the builds
 * its hello named, undefined where there was no hello.
 */
interface Handshake {
  readonly checks: readonly DoctorCheck[];
  readonly profiles: DoctorCheck | undefined;
  readonly isAnswered: boolean;
  readonly builds: HeardBuilds | undefined;
}

async function handshakeChecks(input: {
  readonly root: string;
  readonly socketPath: string;
  readonly token: string;
}): Promise<Handshake> {
  const { socketPath } = input;
  const connected = await createSeatdClient({ socketPath, token: input.token });
  if (!connected.ok) {
    const failure = failureOf(connected.error);
    let hello = check("hello", "fail", `${failure.error}: ${failure.reason}`);
    let mismatch: HelloMismatch | undefined;
    if (connected.error.kind === "protocol") {
      // It answered, so something listens there; the client says how its hello differs from seatd's.
      mismatch = connected.error.hello;
    }
    if (mismatch?.kind === "notSeatd") {
      hello = notSeatdHello({ root: input.root, socketPath, reason: failure.reason });
    }
    if (mismatch?.kind === "otherVersion") {
      hello = otherVersionHello({ protocolVersion: mismatch.protocolVersion, reason: failure.reason });
    }
    return {
      checks: [hello, check("capabilities", "skipped", "needs the hello")],
      profiles: undefined,
      isAnswered: false,
      builds: undefined,
    };
  }
  const client = connected.value;
  try {
    return {
      checks: [
        check("hello", "ok", `protocol ${client.hello.protocolVersion}`),
        capabilitiesCheck(client.hello.capabilities),
      ],
      profiles: await daemonProfilesCheck(client),
      isAnswered: true,
      builds: await daemonBuildsOf(client),
    };
  } finally {
    client.close();
  }
}

/**
 * The terminal holder, which must be listening before the daemon starts. A daemon that answers with no holder's
 * socket in its root runs without one (`SEATD_TERMINAL_HOLDER=off`), which works but ends its seats when it stops.
 */
async function holderCheck(root: Result<string, string>, isDaemonAnswering: boolean): Promise<DoctorCheck> {
  if (!root.ok) {
    return check("holder", "skipped", "needs the root");
  }
  const holderPath = pathInRoot(root.value, HOLDER_SOCKET);
  if (await holderAnswers(holderPath)) {
    return check("holder", "ok", holderPath);
  }
  if (isDaemonAnswering) {
    return check("holder", "warn", `no holder at ${holderPath}; the daemon runs without one`);
  }
  return check("holder", "fail", `no holder at ${holderPath}; seatd-holder starts first, then seatd-daemon`);
}

/**
 * The user's systemd as this shell reaches it, which every Linux seat's scope is started through; a Mac's seats need
 * none. The daemon starts scopes from its own environment, so a bus this shell cannot reach only warns: it never
 * changes doctor's verdict.
 */
async function systemdCheck(env: Environment): Promise<DoctorCheck> {
  const bus = await userBus(env);
  switch (bus.kind) {
    case "notLinux":
      return check("systemd", "ok", "not needed: seats here run in session containment");
    case "noSystemdRun":
      return check("systemd", "warn", "systemd-run is not installed, so seats cannot be capped");
    case "unreachable":
      return check("systemd", "warn", `this shell cannot reach the user's systemd: ${bus.reason}`);
    default:
      return check("systemd", "ok", `user manager at ${bus.via}`);
  }
}

/** The root as the checks read it: the folder, or the words that say why it cannot be placed. */
function rootForChecks(placed: Result<string, RootRefusal>): Result<string, string> {
  if (placed.ok) {
    return placed;
  }
  return err(rootFailureOf(placed.error).reason);
}

/** What the handshake waits on when it cannot run: the token when the socket is fine, the socket otherwise. */
function blockerOf(socket: DoctorCheck): "token" | "socket" {
  if (socket.status === "ok") {
    return "token";
  }
  return "socket";
}

/**
 * Which services are installed, asked only when the socket or the holder is not ok: those are the checks whose next
 * step is a command that starts a service, and a healthy host is not asked.
 */
function installedFor(
  env: Environment,
  checks: readonly DoctorCheck[],
): Promise<InstalledServices | undefined> {
  const needsStart = checks.some(
    (entry) => (entry.name === "socket" || entry.name === "holder") && entry.status !== "ok",
  );
  if (!needsStart) {
    return Promise.resolve(undefined);
  }
  return installedServices(env);
}

/** What brings this seatd to another build: `seatd upgrade`, the program that manages its folder, or its own user. */
function ownBuild(): Translated["own"] {
  if (CLI_BUILD.kind === "source") {
    return "source";
  }
  const installed = installedOf({});
  if (installed.ok) {
    return "installed";
  }
  if (installed.error.error === "MANAGED_INSTALL") {
    return "managed";
  }
  return "loose";
}

/**
 * What Rosetta 2 translates here, said only where it translates some of seatd. An upgrade has just replaced the build
 * this seatd is of, so what this seatd is says nothing of the one installed.
 */
function rosettaLines(isReplaced: boolean, restart: string): readonly DoctorCheck[] {
  const { isOwn, running } = translatedHere();
  let own: Translated["own"];
  if (isOwn && !isReplaced) {
    own = ownBuild();
  }
  const found = rosettaCheck({ own, running }, restart);
  if (found === undefined) {
    return [];
  }
  return [found];
}

/**
 * Every check in order, each that failed or warned with what to do about it on this host. `isReplaced` is an upgrade's:
 * the build this seatd is of is no longer the one installed.
 */
export async function runChecks(input: {
  readonly env: Environment;
  readonly rootFlag: string | undefined;
  readonly isReplaced?: boolean | undefined;
}): Promise<readonly DoctorCheck[]> {
  const root = rootForChecks(await resolveRuntimeRoot({ rootFlag: input.rootFlag, env: input.env }));
  const address = addressFor(root);
  const socket = await socketCheck(address);
  const reading = await readTokenFor(input.env, root);
  const checks: DoctorCheck[] = [socket, reading.check];
  let handshake: Handshake = {
    checks: [
      check("hello", "skipped", `needs the ${blockerOf(socket)}`),
      check("capabilities", "skipped", "needs the hello"),
    ],
    profiles: undefined,
    isAnswered: false,
    builds: undefined,
  };
  if (root.ok && address.ok && socket.status === "ok" && reading.token !== undefined) {
    handshake = await handshakeChecks({ root: root.value, socketPath: address.value, token: reading.token });
  }
  checks.push(...handshake.checks);
  checks.push(handshake.profiles ?? (await offlineProfilesCheck(root, input.env)));
  checks.push(await holderCheck(root, handshake.isAnswered), await systemdCheck(input.env));
  const platform = hostPlatform();
  const restart = restartDaemonCommand(platform);
  checks.push(buildCheck({ own: CLI_BUILD, builds: handshake.builds, restart }));
  checks.push(...rosettaLines(input.isReplaced === true, restart));
  checks.push(...(await agentCheckLines(input.env, root)));
  const installed = await installedFor(input.env, checks);
  return checks.map((entry) => withRemediation(entry, platform, { installed }));
}
