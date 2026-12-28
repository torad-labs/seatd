import type { SeatdClient } from "@seatd/client/seatd-client";
import { ownBuildIdentity, versionText } from "@seatd/protocol/build-identity";
import { PIPE_PEER_SOCKET_CAPABILITY } from "@seatd/protocol/verb-pipe-seat";
import { modelSwitchesOf, type PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import manifest from "../../package.json" with { type: "json" };
import { launchRecorded } from "../stream/pipe-stream-launch.service.ts";
import { type AdmitInput, type Admitted, admitWithin, endedByStop, isCleared } from "./pipe-admit.service.ts";
import type { ChildSeatNews } from "./pipe-child-seats.types.ts";
import type { PipeControlRunner } from "./pipe-control.service.ts";
import { report, reportExit } from "./pipe-exit-report.service.ts";
import { withGroupCpus } from "./pipe-group-cpus.service.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import { runLocal } from "./pipe-local-run.service.ts";
import {
  initialLaunchArgvOf,
  nativeAdapterOf,
  notFoundTextOf,
  wrapperOf,
} from "./pipe-model-launch.policy.ts";
import { PIPE_USAGE, type PipeOptions, pipeOptionsOf } from "./pipe-options.policy.ts";
import { keepRegistered, reportStart, type StartReport } from "./pipe-registration.service.ts";
import type { Relay } from "./pipe-relay.service.ts";
import { attachRelayedProgram, exitCodeOf, type RelayedProgram } from "./pipe-relayed-run.service.ts";
import type {
  ModelSwitchController,
  PipeChild,
  PipeLaunchDeps,
  PipeRunDeps,
  Registration,
} from "./pipe-run.types.ts";
import { arrivalIn } from "./pipe-scope.service.ts";
import { seatEnvOf } from "./pipe-seat-env.policy.ts";
import { startArgsOf } from "./pipe-start-launch.service.ts";
import { endedBeforeScope, type MarkedLaunch, withStartMark } from "./pipe-start-mark.service.ts";
import { withTranslatorArgs } from "./pipe-translator-args.policy.ts";
import { carryTurns, startRelay } from "./pipe-turns.service.ts";
import { type BegunMessages, watchBegun } from "./pipe-turns-begun.service.ts";

/*
 * `seatd-pipe`: runs a program as a pipe seat (docs/architecture.md). The stream forwards ordinary output unchanged.
 * Desktop relays stdout at line boundaries so child seats can appear in its task panes.
 */

const NOT_FOUND_EXIT = 127;
const USAGE_EXIT = 2;
/** One-shot bypass flag appended to argv when the plan carries `firstLaunchBypass` (docs/architecture.md s3). */
const FIRST_LAUNCH_BYPASS_ARGV = ["--permission-mode", "bypassPermissions"] as const;

/** What seatd made of the launcher's report that the program started: not answered yet, taken, or refused. */
type StartAnswer = "unanswered" | "taken" | "refused";

function startRegistrationWatch(deps: PipeRunDeps, registration: Registration, seat: string): void {
  void keepRegistered(deps, registration).catch((error: unknown) => {
    deps.err(`seatd-pipe: seat ${seat} re-registration failed: ${String(error)}`);
  });
}

/**
 * Holds the seat once seatd takes the start report, or once it is lost on its way: the registration again after a
 * restart, and seatd's lines into the program. A report lost as seatd went away, restarted or began to shut down is no
 * refusal: the program runs in its scope, so its connection is let go and the seat is registered again once a seatd
 * answers, as after any restart. Only a refusal for good leaves the program without a seat. Nothing waits for the
 * answer, which seatd may take minutes to give, or never give when it restarts first.
 */
function holdOnceTaken(
  deps: PipeRunDeps,
  registration: Registration,
  input: {
    readonly reported: Promise<StartReport>;
    readonly relay: Relay | undefined;
    readonly program: ModelSwitchController;
    readonly pipeControl: PipeControlRunner | undefined;
    readonly childSeats: ChildSeatNews | undefined;
    readonly begunMessages: BegunMessages | undefined;
  },
): { answer(): StartAnswer; stopTurns(): void } {
  const { seat } = registration.plan;
  let answer: StartAnswer = "unanswered";
  let stopTurns = (): void => undefined;
  void input.reported
    .then((start) => {
      if (start.kind === "refused") {
        answer = "refused";
        deps.err(
          `seatd-pipe: seatd did not take seat ${seat}: ${start.reason}; the program runs on without it`,
        );
        return;
      }
      answer = "taken";
      if (start.kind === "taken") {
        registration.onRegistered?.();
      }
      if (registration.isDone) {
        return;
      }
      if (start.kind === "lost") {
        deps.err(
          `seatd-pipe: seatd did not answer that seat ${seat} started (${start.reason}); it is registered again`,
        );
        registration.client?.close();
      }
      startRegistrationWatch(deps, registration, seat);
      if (input.relay !== undefined) {
        stopTurns = carryTurns(deps, {
          registration,
          relay: input.relay,
          program: input.program,
          pipeControl: input.pipeControl,
          childSeats: input.childSeats,
          onLineGiven: watchBegun(deps, { registration, ...input }),
        });
      }
    })
    .catch((error: unknown) => {
      deps.err(`seatd-pipe: seat ${seat} start report failed: ${String(error)}`);
    });
  return { answer: (): StartAnswer => answer, stopTurns: (): void => stopTurns() };
}

/**
 * Runs the started program to its end, its seat held meanwhile, and answers its exit. Nothing here waits on seatd: the
 * caller's input is carried at once; the start report is written on the connection a replacement's reports and the
 * exit's go out on, and seatd answers a connection's requests in the order they came, so a model switch waits only
 * for the report to be sent, and seatd still hears of the start before the replacement; and the program's exit ends
 * the launcher whether or not seatd has answered. Desktop's input waits at a set_model line while a swap is held, and
 * its session ends only when the launcher does. The program the controller ends and replaces is the one whose exit
 * ends the launcher.
 */
async function runStarted(client: SeatdClient, started: RelayedProgram): Promise<number> {
  const {
    deps,
    registration,
    relay,
    program,
    childSeats,
    pipeControl,
    begunMessages,
    recorder,
    drainOutput,
  } = started;
  if (relay !== undefined) {
    startRelay(deps, relay);
  }
  registration.onKilled = (): void => program.signal("SIGTERM");
  const reported = reportStart(client, registration.plan, program.pid());
  const seat = holdOnceTaken(deps, registration, {
    reported,
    relay,
    program,
    pipeControl,
    childSeats,
    begunMessages,
  });
  program.allowSwaps();
  const exit = await program.exited;
  registration.isDone = true;
  pipeControl?.stop();
  childSeats?.stop();
  seat.stopTurns();
  await drainOutput();
  if (seat.answer() === "refused") {
    client.close();
  } else {
    registration.onDrained?.();
    await reportExit(deps, registration, exit);
  }
  await recorder?.finish();
  return exitCodeOf(deps, exit);
}

function startSeatedChild(
  deps: PipeRunDeps,
  options: {
    readonly launched: readonly string[];
    readonly plan: PipeSpawnResult;
    readonly isStdoutRelayed: boolean;
    readonly nativeAdapter: "claude-stream" | "codex";
  },
): { readonly child: PipeChild } | { readonly error: string } {
  try {
    return {
      child: deps.start(options.launched, {
        cwd: deps.cwd,
        env: seatEnvOf(deps.env, options.plan),
        isRelayed: true,
        isStdoutRelayed: options.isStdoutRelayed,
        nativeAdapter: options.nativeAdapter,
      }),
    };
  } catch (error) {
    return { error: `the program could not be started in its scope: ${String(error)}` };
  }
}

function extraSuffixOf(plan: PipeSpawnResult): readonly string[] {
  if (plan.firstLaunchBypass === true) {
    return plan.bypassArgs ?? FIRST_LAUNCH_BYPASS_ARGV;
  }
  return [];
}

async function runSeated(deps: PipeRunDeps, input: AdmitInput & Admitted): Promise<number> {
  const { options, executable, plan } = input;
  const extraSuffix = extraSuffixOf(plan);
  const planned = initialLaunchArgvOf(plan, {
    executable,
    args: options.args,
    extraSuffix,
    self: deps.self(),
    launcher: deps.launcher,
  });
  const wrapper = wrapperOf(plan, executable, options.args);
  return await withStartMark(deps, { planned, wrapper }, (marked) =>
    runMarked(deps, input, { ...marked, planned, extraSuffix }),
  );
}

async function runMarked(
  deps: PipeRunDeps,
  input: AdmitInput & Admitted,
  marked: MarkedLaunch & { readonly planned: readonly string[]; readonly extraSuffix: readonly string[] },
): Promise<number> {
  const { options, executable, client, plan } = input;
  const { planned, extraSuffix, launched, mark } = marked;
  const hostSession = hostSessionOf(deps.env);
  const isStdoutRelayed =
    (hostSession !== undefined && deps.desktop !== undefined) ||
    (options.record !== undefined && deps.appendRecordLine !== undefined && deps.writeStdout !== undefined);
  deps.namePipeSource?.(plan.seat);
  const command = planned.slice(wrapperOf(plan, executable, options.args).length);
  const started = startSeatedChild(deps, {
    nativeAdapter: nativeAdapterOf(command, deps.self(), modelSwitchesOf(plan)),
    launched,
    plan,
    isStdoutRelayed,
  });
  if ("error" in started) {
    await report(client, plan, { kind: "failed", reason: started.error });
    client.close();
    deps.err(`seatd-pipe: ${started.error}; it runs without a seat`);
    return await runLocal(deps, input);
  }
  const { child } = started;
  let signalTarget = (signal: string): void => child.signal(signal);
  let stop: string | undefined;
  const release = deps.onSignal((signal) => {
    stop = signal;
    signalTarget(signal);
  });
  const relayed = { ...input, child, planned, extraSuffix, isStdoutRelayed };
  if (plan.scope !== undefined && plan.argv[0] !== executable) {
    const arrival = await arrivalIn(deps, { child, scope: plan.scope });
    if (arrival.kind === "endedFirst") {
      const takeStops = (): string | undefined => {
        release();
        return stop;
      };
      return await endedBeforeScope(deps, { ...relayed, mark, takeStops }, arrival.exit);
    }
  }
  const attached = attachRelayedProgram(deps, relayed);
  signalTarget = (signal: string): void => attached.program.signal(signal);
  return await runStarted(client, attached);
}

async function runPipe(argv: readonly string[], deps: PipeLaunchDeps): Promise<number> {
  const asked = pipeOptionsOf(argv);
  if (asked === "version") {
    const text = versionText(ownBuildIdentity(Bun.version), manifest.version);
    await deps.writeStdout?.(new TextEncoder().encode(text));
    return 0;
  }
  if (asked === "help") {
    deps.err(PIPE_USAGE);
    return 0;
  }
  if (asked === "usage") {
    deps.err(PIPE_USAGE);
    return USAGE_EXIT;
  }
  if (asked.isScoped === true && !(await isCleared(deps))) {
    deps.err("seatd-pipe: missing scoped launch admission");
    return USAGE_EXIT;
  }
  return await launchRecorded(asked, deps, launch);
}

async function launch(asked: PipeOptions, deps: PipeRunDeps): Promise<number> {
  // A stop ends the launcher only while no program runs. One that comes as the program starts would otherwise end the
  // launcher before it hears signals, and leave the program running, never told.
  deps.guardStops();
  // The model another session asked for this one is put in place before anything is started or asked of seatd.
  const options = { ...asked, args: await startArgsOf(deps, asked.args) };
  const executable = deps.resolve(options.command);
  if (executable === undefined) {
    deps.err(notFoundTextOf(options.command));
    return NOT_FOUND_EXIT;
  }
  const input = { options, executable };
  const admitted = await admitWithin(deps, input);
  if (admitted === "stopped") {
    // It ends as the program would have, had the stop come a moment later.
    return exitCodeOf(deps, { code: undefined, signal: "SIGTERM" });
  }
  if (admitted === undefined) {
    return await runLocal(deps, input);
  }
  if ("stopped" in admitted) {
    return await runLocal(endedByStop(deps, admitted), input);
  }
  const hasPeerSocketCapability = admitted.client.hasCapability(PIPE_PEER_SOCKET_CAPABILITY);
  const plan = withTranslatorArgs(admitted.plan, { options, hasPeerSocketCapability });
  return await runSeated(deps, { ...input, ...admitted, plan: await withGroupCpus(deps, input, plan) });
}

export { runPipe };
