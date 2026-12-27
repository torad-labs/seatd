import type { ClientFailure } from "@seatd/client/client-failure";
import { CLI_VARIABLE, chooseTokenSource } from "@seatd/client/fleet-root";
import { resolveRuntimeRoot } from "@seatd/client/root-finder";
import { ERROR_CODE } from "@seatd/protocol/error-codes";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { describeRootRefusal } from "@seatd/protocol/root-folder";
import {
  describeVariableConflict,
  readVariable,
  type VariableConflict,
  type VariableValue,
} from "@seatd/protocol/variable-names";
import { daemonSocket } from "../adapters/host-files/daemon-address.adapter.ts";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import type { CliEnvironment, Environment } from "../cli/cli-environment.types.ts";
import { findToken } from "../cli/fleet-connection.adapter.ts";
import type { AttachChoice } from "../cli/start-command.policy.ts";
import type { ReattachAttempt, ReconnectTiming } from "../session/attach-reconnect.service.ts";
import { type OpenedStream, openStream, type StreamFailure } from "../session/attach-stream.service.ts";

/**
 * What an attach settles before each connection it makes, the first and every reconnect: where the daemon
 * is, the credential and the settings, and the stream opened with them.
 */

/** Attach's own settings, read from the environment before it connects. */
interface AttachSettings {
  /** The detach prefix the environment names, when it names one. */
  readonly prefix: string | undefined;
  /** The file the terminal's size is read from, when the environment names one. */
  readonly sizeFile: string | undefined;
}

/** What attach has settled before it connects: where the daemon is, the credential and the settings. */
interface AttachSetup {
  readonly socketPath: string;
  readonly token: string;
  /**
   * Whether the credential can be shown to a daemon again. A minted attach token cannot: the attach it
   * opens spends it (docs/agent-integration.md section 2), so an attach made with one has nothing to reconnect with.
   */
  readonly canShowAgain: boolean;
  readonly settings: AttachSettings;
}

/** The names a minted attach token is read under, its seatd name and its old one. */
const ATTACH_TOKEN_NAMES: ReadonlySet<string> = new Set([
  CLI_VARIABLE.attachToken.current,
  ...CLI_VARIABLE.attachToken.former,
]);

/** The size file's setting, read only for this process's own terminal, the one place it is used. */
function readSizeFileSetting(
  env: Environment,
  tty: TtyPort | undefined,
): Result<VariableValue | undefined, VariableConflict> {
  if (tty !== undefined) {
    return ok(undefined);
  }
  return readVariable(env, CLI_VARIABLE.attachSizeFile);
}

/**
 * Attach's own settings are read before it connects, so two names that disagree stop it with nothing
 * taken. Fails with the line to print.
 */
function readAttachSettings(env: Environment, tty: TtyPort | undefined): Result<AttachSettings, string> {
  const prefixRead = readVariable(env, CLI_VARIABLE.attachPrefix);
  if (!prefixRead.ok) {
    return err(`attach: ${describeVariableConflict(prefixRead.error)}`);
  }
  const sizeFileRead = readSizeFileSetting(env, tty);
  if (!sizeFileRead.ok) {
    return err(`attach: ${describeVariableConflict(sizeFileRead.error)}`);
  }
  return ok({ prefix: prefixRead.value?.value, sizeFile: sizeFileRead.value?.value });
}

/** The line printed when the daemon would not be connected to. */
function connectFailureLine(failure: ClientFailure): string {
  if (failure.kind === "refused") {
    return `attach: authentication failed: ${failure.error}`;
  }
  return `attach: ${failure.reason}`;
}

/** The line printed when the daemon refused the attach, or the connection failed while asking for it. */
function attachFailureLine(failure: ClientFailure): string {
  if (failure.kind === "refused") {
    return `attach: ${failure.error} ${failure.reason}`.trim();
  }
  return `attach: ${failure.reason}`.trim();
}

/**
 * Settles what attach needs before it connects: the daemon's root, the credential and the settings. Fails
 * with the line to print.
 */
export async function settleSetup(run: AttachRun): Promise<Result<AttachSetup, string>> {
  const { env } = run.environment;
  const placed = await resolveRuntimeRoot({ rootFlag: run.rootFlag, env });
  if (!placed.ok) {
    return err(`attach: ${describeRootRefusal(placed.error)}`);
  }
  const root = placed.value;
  const chosen = chooseTokenSource({ env, root, mode: "attach" });
  if (!chosen.ok) {
    return err(`attach: ${describeVariableConflict(chosen.error)}`);
  }
  const settings = readAttachSettings(env, run.tty);
  if (!settings.ok) {
    return settings;
  }
  // A token that is there but cannot be read is not a missing one: it is named, with the path and the
  // system's cause, as every other command names it (docs/cli-reference.md section 7).
  const found = await findToken(chosen.value);
  if (!found.ok) {
    return err(`attach: ${found.error.reason}`);
  }
  if (found.value === undefined) {
    return err("attach: no attach credential");
  }
  const source = chosen.value;
  const canShowAgain = source.kind !== "env" || !ATTACH_TOKEN_NAMES.has(source.variable);
  const socket = daemonSocket(root);
  if (!socket.ok) {
    return err(`attach: ${socket.error}`);
  }
  return ok({ socketPath: socket.value, token: found.value, canShowAgain, settings: settings.value });
}

/** The line printed when opening the seat's stream failed, at whichever step it stopped. */
export function streamFailureLine(failure: StreamFailure): string {
  if (failure.step === "connect") {
    return connectFailureLine(failure.failure);
  }
  return attachFailureLine(failure.failure);
}

/** Connects with what `setup` settled and opens the seat's stream as the run chose it. */
export function openRunStream(
  run: AttachRun,
  connection: { readonly setup: AttachSetup; readonly tty: TtyPort },
): ReturnType<typeof openStream> {
  const { setup, tty } = connection;
  return openStream({
    socketPath: setup.socketPath,
    token: setup.token,
    choice: { seat: run.seat, ...run.attach },
    tty,
    shouldReadLaunch: setup.canShowAgain,
  });
}

/**
 * One try at attaching to the seat again after the daemon went away. The setup is settled again, because
 * a daemon that restarted may have written a new host token. A daemon that answers and does not know the
 * seat is the one outcome that can end the attach; every other failure is tried again.
 */
export async function reattach(run: AttachRun, tty: TtyPort): Promise<ReattachAttempt<OpenedStream>> {
  const setup = await settleSetup(run);
  if (!setup.ok) {
    return { kind: "unavailable", reason: setup.error, isRefusal: false };
  }
  const opened = await openRunStream(run, { setup: setup.value, tty });
  if (opened.ok) {
    return { kind: "attached", value: opened.value };
  }
  const { failure } = opened.error;
  if (
    failure.kind === "refused" &&
    failure.error === ERROR_CODE.unknownSeat &&
    opened.error.step === "attach"
  ) {
    return { kind: "seat-unknown" };
  }
  return {
    kind: "unavailable",
    reason: streamFailureLine(opened.error),
    isRefusal: failure.kind === "refused",
  };
}

export interface AttachRun {
  readonly seat: string;
  readonly attach: AttachChoice;
  readonly environment: CliEnvironment;
  /** `--root`, when the line had one. The `seatd-attach` bin has no such option. */
  readonly rootFlag: string | undefined;
  /** The operator's terminal. Left out, it is this process's own. */
  readonly tty?: TtyPort;
  /** How the attach paces its tries to reconnect. Left out, it is the pacing a person's attach uses. */
  readonly reconnectTiming?: ReconnectTiming | undefined;
}
