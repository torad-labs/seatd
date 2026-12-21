import type { SeatdClient } from "@seatd/client/seatd-client";
import { ownBuildIdentity, versionText } from "@seatd/protocol/build-identity";
import { PIPE_PEER_SOCKET_CAPABILITY } from "@seatd/protocol/verb-pipe-seat";
import type { PipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import manifest from "../../package.json" with { type: "json" };
import { sourceRoot } from "../adapters/host-files/pipe-sources.adapter.ts";
import { launchDriven } from "../stream-v2/pipe-driven-launch.service.ts";
import { launchWithStream } from "../stream-v2/pipe-stream-launch.service.ts";
import { type AdmitInput, type Admitted, admitWithin } from "./pipe-admit.service.ts";
import type { ChildSeatNews } from "./pipe-child-seats.types.ts";
import type { PipeControlRunner } from "./pipe-control.service.ts";
import { report, reportExit } from "./pipe-exit-report.service.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import { runLocal, runUnseated } from "./pipe-local-run.service.ts";
import { initialLaunchArgvOf } from "./pipe-model-launch.policy.ts";
import { openPipeObservation } from "./pipe-observation.adapter.ts";
import { PIPE_USAGE, type PipeOptions, pipeOptionsOf } from "./pipe-options.policy.ts";
import { keepRegistered, reportStart, type StartReport } from "./pipe-registration.service.ts";
import type { Relay } from "./pipe-relay.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import { attachRelayedProgram, exitCodeOf, type RelayedProgram } from "./pipe-relayed-run.service.ts";
import type {
  ChildExit,
  ModelSwitchController,
  PipeChild,
  PipeRunDeps,
  Registration,
} from "./pipe-run.types.ts";
import { arrivalIn } from "./pipe-scope.service.ts";
import { seatEnvOf } from "./pipe-seat-env.policy.ts";
import { startArgsOf } from "./pipe-start-launch.service.ts";
import { withTranslatorArgs } from "./pipe-translator-args.policy.ts";
import { carryTurns, startRelay } from "./pipe-turns.service.ts";

/*
 * `seatd-pipe`: runs a program as a pipe seat (32-pipe-seats.md). Ordinary pipe seats inherit stdout/stderr
 * unchanged; Desktop stream-json seats relay stdout newline-safely so child seats project into Desktop task panes.
 */

const NOT_FOUND_EXIT = 127;
const USAGE_EXIT = 2;
/** Wrapper failure exit (`systemd-run` on Linux when containment could not be made). */
const WRAPPER_FAILURE_EXIT = 1;
/** One-shot bypass flag appended to argv when the plan carries `firstLaunchBypass` (32-pipe-seats.md s3). */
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
  const { deps, registration, relay, program, childSeats, pipeControl, recorder, drainOutput } = started;
  if (relay !== undefined) {
    startRelay(deps, relay);
  }
  const reported = reportStart(client, registration.plan, program.pid());
  const seat = holdOnceTaken(deps, registration, { reported, relay, program, pipeControl, childSeats });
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

/**
 * The end, before it was seen in its containment, of a program started through a wrapper. A wrapper that could not
 * make the containment exits 1 without running the program, as `systemd-run` does, so the program runs without a
 * seat, on input nothing has read. Any other end is the program's own, reached and ended between two looks, and is
 * its exit: it never runs twice for another reason. A launch with no wrapper never comes here: its exit is the
 * program's.
 */
async function endedBeforeScope(
  deps: PipeRunDeps,
  admitted: Admitted & { readonly argv: readonly string[] },
  exit: ChildExit,
): Promise<number> {
  const { client, plan, argv } = admitted;
  if (exit.code === WRAPPER_FAILURE_EXIT && exit.signal === undefined) {
    const reason = `${plan.argv[0] ?? "the containment's wrapper"} exited ${WRAPPER_FAILURE_EXIT} before the program reached its scope`;
    await report(client, plan, { kind: "failed", reason });
    client.close();
    deps.err(`seatd-pipe: ${reason}; the program runs without a seat`);
    return await runUnseated(deps, argv);
  }
  await report(client, plan, { kind: "failed", reason: "the program ended before it was seen in its scope" });
  client.close();
  return exitCodeOf(deps, exit);
}

function startSeatedChild(
  deps: PipeRunDeps,
  options: {
    readonly planned: readonly string[];
    readonly plan: PipeSpawnResult;
    readonly isStdoutRelayed: boolean;
  },
): { readonly child: PipeChild } | { readonly error: string } {
  try {
    return {
      child: deps.start(options.planned, {
        cwd: deps.cwd,
        env: seatEnvOf(deps.env, options.plan),
        isRelayed: true,
        isStdoutRelayed: options.isStdoutRelayed,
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
  const { options, executable, client, plan } = input;
  const argv = [executable, ...options.args];
  const extraSuffix = extraSuffixOf(plan);
  const hostSession = hostSessionOf(deps.env);
  const isStdoutRelayed =
    (hostSession !== undefined && deps.desktop !== undefined) ||
    (options.record !== undefined && deps.appendRecordLine !== undefined && deps.writeStdout !== undefined);
  const planned = initialLaunchArgvOf(plan, {
    executable,
    args: options.args,
    extraSuffix,
    self: deps.self(),
    launcher: deps.launcher,
  });
  deps.namePipeSource?.(plan.seat);
  const started = startSeatedChild(deps, {
    planned,
    plan,
    isStdoutRelayed,
  });
  if ("error" in started) {
    await report(client, plan, { kind: "failed", reason: started.error });
    client.close();
    deps.err(`seatd-pipe: ${started.error}; it runs without a seat`);
    return await runUnseated(deps, argv);
  }
  const { child } = started;
  let signalTarget = (signal: string): void => child.signal(signal);
  deps.onSignal((signal) => signalTarget(signal));
  if (plan.scope !== undefined && plan.argv[0] !== executable) {
    const arrival = await arrivalIn(deps, { child, scope: plan.scope });
    if (arrival.kind === "endedFirst") {
      child.abandonOutput?.();
      return await endedBeforeScope(deps, { client, plan, argv }, arrival.exit);
    }
  }
  const attached = attachRelayedProgram(deps, { ...input, child, planned, extraSuffix, isStdoutRelayed });
  signalTarget = (signal: string): void => attached.program.signal(signal);
  return await runStarted(client, attached);
}

async function runPipe(argv: readonly string[], deps: PipeRunDeps): Promise<number> {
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
  if (asked.managedV2 !== undefined) {
    return await launchDriven(asked, asked.managedV2, deps);
  }
  if (asked.streamV2 !== undefined || deps.pathLease !== undefined) {
    try {
      const source = crypto.randomUUID();
      const directory = asked.streamV2 ?? `${sourceRoot(deps.env)}/${source}`;
      if (asked.adapter !== undefined || asked.pipeProfile !== undefined || asked.translator !== undefined) {
        return await launchDriven({ ...asked, source }, directory, deps);
      }
      return await launchWithStream({ ...asked, source }, directory, deps, launch);
    } catch (error) {
      deps.err(`seatd-pipe: journal failed: ${describeError(error)}`);
      return 1;
    }
  }
  const eventsDir = asked.events;
  if (eventsDir === undefined) {
    return await launch(asked, deps);
  }
  let observer: ReturnType<typeof openPipeObservation>;
  try {
    observer = openPipeObservation(eventsDir, deps.signals, deps.timer);
  } catch (error) {
    deps.err(`seatd-pipe: --events needs a new private absolute directory: ${describeError(error)}`);
    return USAGE_EXIT;
  }
  let code: number | undefined;
  try {
    code = await launch(asked, { ...deps, start: observer.start });
    return code;
  } finally {
    await observer.close(code);
  }
}

async function launch(asked: PipeOptions, deps: PipeRunDeps): Promise<number> {
  // The model another session asked for this one is put in place before anything is started or asked of seatd.
  const options = { ...asked, args: await startArgsOf(deps, asked.args) };
  const executable = deps.resolve(options.command);
  if (executable === undefined) {
    deps.err(`seatd-pipe: ${options.command}: command not found`);
    return NOT_FOUND_EXIT;
  }
  const input = { options, executable };
  const admitted = await admitWithin(deps, input);
  if (admitted === undefined) {
    return await runLocal(deps, input);
  }
  const hasPeerSocketCapability = admitted.client.hasCapability(PIPE_PEER_SOCKET_CAPABILITY);
  return await runSeated(deps, {
    ...input,
    ...admitted,
    plan: withTranslatorArgs(admitted.plan, { options, hasPeerSocketCapability }),
  });
}

export { runPipe };
