import { seatRunsDaemonFailure } from "@seatd/protocol/wire-refusals";
import type { SeatRecoveryRepository } from "#features/daemon/seat-recovery.repository.ts";
import type {
  SeatControl,
  SeatGone,
  SeatStartFailure,
  SeatStartOutcome,
  SeatStartRequest,
  SeatStopRefused,
} from "#features/declarations/seat-control.port.ts";
import type { ChoiceFlags } from "#features/harnesses/harness.types.ts";
import {
  choiceArgs,
  executableToLaunch,
  seatEnvWithEndpoint,
} from "#features/harnesses/harness-launch.policy.ts";
import type { ExecutableLookup } from "#features/seats/executable-lookup.port.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type { SpawnRequest } from "#features/seats/seat.types.ts";
import type { SeatWriteFailure } from "#features/seats/seat-input.types.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DaemonConfig } from "./daemon-config.ts";

/** What a declared provider is started as, its profile's provider name, and the variable its endpoint goes in. */
interface Launch {
  readonly executable: string;
  /** The flags the program takes its model and effort by, from its profile; none without a profile or when it takes neither. */
  readonly choiceFlags: ChoiceFlags | undefined;
  readonly endpointEnvKey: string | undefined;
}

/**
 * What a declared provider is started as, and the variable its endpoint goes in, from its harness
 * profile: a bare name trust resolves, or a path trust vets (`harness-launch.policy.ts`). Refused with
 * the reason when there is nothing to start: an unknown provider, or no local harness installed.
 */
function launchOf(
  provider: string,
  daemon: Pick<SeatControlBridgeDeps, "config" | "files">,
): Result<Launch, string> {
  const profile = daemon.config.harnesses.profileOf(provider);
  if (profile === undefined) {
    return ok({ executable: provider, choiceFlags: undefined, endpointEnvKey: undefined });
  }
  const executable = executableToLaunch(profile.executable, {
    localHarnessOverride: daemon.config.trustSettings.localHarnessOverride,
    loginShell: daemon.config.seatEnv.SHELL,
    isRegularFile: (path: string): boolean => {
      const parsed = parseAbsolutePath(path);
      return parsed.ok && daemon.files.isRegularFile(parsed.value);
    },
  });
  if (!executable.ok) {
    return executable;
  }
  return ok({
    executable: executable.value,
    choiceFlags: profile.choiceFlags,
    endpointEnvKey: profile.endpointEnvKey,
  });
}

/** A declaration's working directory, which must be absolute when it names one. */
function workDirOf(
  raw: string | undefined,
): Result<AbsolutePath | undefined, { readonly kind: "launchFailed"; readonly reason: string }> {
  if (raw === undefined) {
    return ok(undefined);
  }
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    return err({ kind: "launchFailed", reason: "workDir must be an absolute path" });
  }
  return ok(parsed.value);
}

/** The spawn a declared start asks for. */
function spawnOf(
  request: SeatStartRequest,
  options: {
    readonly launch: Launch;
    readonly workDir: AbsolutePath | undefined;
    readonly config: SeatLaunchConfig;
  },
): SpawnRequest {
  const { launch, workDir, config } = options;
  const extraArgs = request.extraArgs ?? [];
  return {
    seat: request.seat,
    provider: launch.executable,
    workDir,
    // A declared seat is operational: only an RL episode carries a label.
    episodeLabel: undefined,
    // The declared model and effort go to a harness that takes them as flags, ahead of the declared args
    // (`harness-launch.policy.ts`), so the seat runs what it was started with and not its launcher's default.
    extraArgs: [
      ...choiceArgs(launch.choiceFlags, { model: request.model, effort: request.effort, extraArgs }),
      ...extraArgs,
    ],
    recoveryAttempt: request.recoveryAttempt,
    // A harness that takes an endpoint reads it from its profile's variable (section 2.4).
    env: seatEnvWithEndpoint(
      { ...config.seatEnv, ...request.env },
      { endpoint: request.endpoint, envKey: launch.endpointEnvKey },
    ),
    model: request.model,
    labels: NO_LABELS,
    requester: { kind: "host" },
    group: request.group,
    work: request.work,
    // The session it resumes, or the new one a fresh start pins, stays inside the daemon: its argv is answered with it
    // written as `{session}`.
    session: request.resumeSessionId ?? request.pinnedSessionId,
  };
}

/** What of the daemon's config a declared start reads: the harness profiles, trust, and the seats' environment. */
export type SeatLaunchConfig = Pick<DaemonConfig, "harnesses" | "trustSettings" | "seatEnv">;

/** What the bridge is built from: the seats it starts and stops, the config, and the machine's files. */
export interface SeatControlBridgeDeps {
  readonly seats: SeatService;
  readonly config: SeatLaunchConfig;
  /** Where a profile's executable is looked for, as provider trust looks. */
  readonly files: Pick<ExecutableLookup, "isRegularFile">;
  readonly recovery?: Pick<SeatRecoveryRepository, "cancellationOf" | "allow" | "beginAttempt">;
}

/**
 * Declarations' view of seats: a start is a spawn of the declared provider, and a stop is a kill.
 * The spawn token travels in the outcome to the verb that asked and is never logged here. The model and
 * effort reach a harness that takes them as flags on its command line, and effort is otherwise for display
 * and scheduling (docs/cli-reference.md section 2.2, as changed on November 10, 2026).
 * The wake turn is not sent here: the declarations service types it through `write` once the seat
 * is up and reports the truth, so this side says `isWakeSent: false` and a second wake never runs.
 */
export function createSeatControlBridge(deps: SeatControlBridgeDeps): SeatControl {
  const { seats, config, files } = deps;
  return {
    start: async (request: SeatStartRequest): Promise<Result<SeatStartOutcome, SeatStartFailure>> => {
      const cancellation = deps.recovery?.cancellationOf(request.seat);
      if (request.provider === undefined) {
        return err({ kind: "notDeclared" });
      }
      const launch = launchOf(request.provider, { config, files });
      if (!launch.ok) {
        return err({ kind: "providerUntrusted", detail: launch.error });
      }
      const workDir = workDirOf(request.workDir);
      if (!workDir.ok) {
        return err(workDir.error);
      }
      if (
        request.recoveryAttempt !== undefined &&
        deps.recovery?.beginAttempt(request.seat, request.recoveryAttempt) === false
      ) {
        return err({ kind: "launchFailed", reason: "automatic restoration was cancelled before launch" });
      }
      const spawned = await seats.spawn(
        spawnOf(request, { launch: launch.value, workDir: workDir.value, config }),
      );
      if (!spawned.ok) {
        return err(spawned.error);
      }
      const { seat, pid, token, extensionFields, episode } = spawned.value;
      if (cancellation !== undefined) {
        deps.recovery?.allow(seat, cancellation);
      }
      return ok({ seat, pid, token, extensionFields, episode, isWakeSent: false, warnings: [] });
    },
    stop: async (seat: SeatName): Promise<Result<void, SeatGone | SeatStopRefused>> => {
      const killed = await seats.kill(seat);
      if (killed.ok) {
        return killed;
      }
      if (killed.error.kind === "seatRunsDaemon") {
        return err({ kind: "stopRefused", reason: seatRunsDaemonFailure(seat).reason });
      }
      return err(killed.error);
    },
    isAlive: (seat: SeatName): boolean => seats.isAlive(seat),
    untilEnded: (
      seat: SeatName,
      options?: Parameters<SeatControl["untilEnded"]>[1],
    ): Promise<Result<void, SeatStartFailure>> => seats.untilEnded(seat, options),
    forgetExited: (seat: SeatName): boolean => seats.forgetExited(seat),
    isNameHeld: (seat: SeatName): boolean => seats.isNameHeld(seat),
    pidOf: (seat: SeatName): number | undefined => seats.summary(seat)?.pid,
    isShellSeat: (seat: SeatName): boolean => seats.isShellSeat(seat),
    write: (seat: SeatName, bytes: Uint8Array): Result<void, SeatWriteFailure> => seats.write(seat, bytes),
  };
}
