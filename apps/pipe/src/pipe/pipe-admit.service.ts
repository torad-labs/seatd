import type { ClientFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { Result } from "@seatd/protocol/protocol-result";
import {
  SEAT_CLASSIFICATION_CAPABILITY,
  type SeatClassificationInput,
} from "@seatd/protocol/seat-classification";
import type { SeatPlacement } from "@seatd/protocol/seat-placement";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import {
  PIPE_SEATS_CAPABILITY,
  PIPE_SWAP_REPORTS_CAPABILITY,
  pipeSpawnArgumentsOf,
} from "@seatd/protocol/verb-pipe-seat";
import { type PipeSpawnResult, readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { isNameTakenRefusal } from "@seatd/protocol/wire-refusals";
import { report } from "./pipe-exit-report.service.ts";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import type { PipeOptions } from "./pipe-options.policy.ts";
import type { PipeLaunchDeps, PipeRunDeps } from "./pipe-run.types.ts";

/*
 * Seat admission for `seatd-pipe`: connects to `seatd` within `ADMIT_DEADLINE_MS` and asks for a `pipeSpawn` plan.
 * When `seatd` cannot admit a seat, returns undefined so the caller's program still runs unseated, and the launcher
 * says why in one plain line on its error output. It says it once: the deadline's line is the only one when seatd
 * answers after the program has started without a seat. A stop of the seat it waited for is no such case: nothing is to
 * run, and a program that started without the seat by then is to end.
 *
 * A name the launcher picked itself may be taken by another launcher that picked it in the same moment: it then picks
 * another and asks again, until the deadline. A name the caller gave is asked for once.
 */

/** How long seatd has to admit the seat before the program runs without one. */
const ADMIT_DEADLINE_MS = 5000;

/** A seat seatd admitted: the connection it was admitted on and the plan to start the program by. */
interface Admitted {
  readonly client: SeatdClient;
  readonly plan: PipeSpawnResult;
}

/** seatd did not answer in time, so the program runs without a seat, until the seat it waited for is `stopped`. */
interface Unanswered {
  readonly stopped: Promise<void>;
}

interface AdmitInput {
  readonly options: PipeOptions;
  readonly executable: string;
}

/** The launcher's one line that its program runs without a seat, unless the deadline has said so already. */
function sayUnseated(deps: PipeRunDeps, input: { isLate(): boolean; readonly because: string }): void {
  if (input.isLate()) {
    return;
  }
  deps.err(`seatd-pipe: ${input.because}; the program runs without a seat`);
}

function lastOf(path: string): string {
  return path.split("/").findLast((part) => part.length > 0) ?? path;
}

/** An admission under way: what it is for, the connection it is asked on, and whether the deadline has passed. */
interface Admitting extends AdmitInput {
  readonly client: SeatdClient;
  isLate(): boolean;
}

function isClassified(options: PipeOptions): boolean {
  return options.kind !== undefined || options.isEphemeral === true || options.tags !== undefined;
}

/** Where the seat is put and what it is for, as far as this seatd takes it. */
function placementOf({ options, client }: Admitting): SeatPlacement & SeatClassificationInput {
  const placement = { ...(options.group !== undefined && { group: options.group }) };
  if (!client.hasCapability(SEAT_CLASSIFICATION_CAPABILITY)) {
    return placement;
  }
  return {
    ...placement,
    ...(options.kind !== undefined && { kind: options.kind }),
    ...(options.isEphemeral === true && { isEphemeral: true }),
    ...(options.tags !== undefined && { tags: options.tags }),
  };
}

function isNameTaken(planned: Result<PipeSpawnResult, ClientFailure>, seat: string): boolean {
  return !planned.ok && planned.error.kind === "refused" && isNameTakenRefusal(planned.error, seat);
}

/** Whether a stop of the seat ended this launch, which waited for the seat before it. */
function isStopped(failure: ClientFailure): boolean {
  return failure.kind === "refused" && failure.reason.includes(REFUSAL_REASON.stoppedWhileWaiting);
}

/** Asks for the seat by its name, and by another when the launcher picked it and another seat has it by now. */
async function planNamed(
  deps: PipeRunDeps,
  input: Admitting,
  refused: ReadonlySet<string>,
): Promise<PipeSpawnResult | "stopped" | undefined> {
  const { options, executable, client, isLate } = input;
  const program = options.program ?? lastOf(executable);
  const seat = options.name ?? (await deps.nameFor({ program, client, refused }));
  // When the deadline passed while the name was looked for, the program already runs, and no seat is asked for.
  if (isLate()) {
    return undefined;
  }
  const planned = await client.call("pipeSpawn", {
    args: pipeSpawnArgumentsOf({
      ...placementOf(input),
      seat,
      provider: executable,
      workDir: deps.cwd,
      extraArgs: options.args,
      adopt: undefined,
      hostSession: hostSessionOf(deps.env),
    }),
    read: readPipeSpawnResult,
  });
  if (options.name === undefined && isNameTaken(planned, seat) && !isLate()) {
    return await planNamed(deps, input, new Set([...refused, seat]));
  }
  if (isClassified(options) && !client.hasCapability(SEAT_CLASSIFICATION_CAPABILITY)) {
    deps.err(
      `seatd-pipe: this seatd does not advertise ${SEAT_CLASSIFICATION_CAPABILITY}; omitting --kind/--ephemeral/--tag for seat ${seat}`,
    );
  }
  if (planned.ok) {
    return planned.value;
  }
  if (isStopped(planned.error)) {
    let said = planned.error.reason;
    if (isLate()) {
      said = `seat ${seat} was stopped before seatd admitted it, so the program started without it is ended`;
    }
    deps.err(`seatd-pipe: ${said}`);
    return "stopped";
  }
  sayUnseated(deps, { isLate, because: `seatd refused the seat ${seat}: ${planned.error.reason}` });
  return undefined;
}

async function planOn(deps: PipeRunDeps, input: Admitting): Promise<PipeSpawnResult | "stopped" | undefined> {
  const { client, isLate } = input;
  if (!client.hasCapability(PIPE_SEATS_CAPABILITY)) {
    sayUnseated(deps, { isLate, because: "this seatd runs no pipe seats" });
    return undefined;
  }
  if (!client.hasCapability(PIPE_SWAP_REPORTS_CAPABILITY)) {
    sayUnseated(deps, { isLate, because: "this seatd takes no swap reports" });
    return undefined;
  }
  return await planNamed(deps, input, new Set());
}

async function admitSeat(
  deps: PipeRunDeps,
  input: AdmitInput & { isLate(): boolean },
): Promise<Admitted | "stopped" | undefined> {
  const connected = await deps.connect(input.options.root);
  if (!connected.ok) {
    sayUnseated(deps, { isLate: input.isLate, because: `seatd is not reachable (${connected.error})` });
    return undefined;
  }
  const client = connected.value;
  if (input.isLate()) {
    client.close();
    return undefined;
  }
  const plan = await planOn(deps, { ...input, client });
  if (plan === undefined || plan === "stopped") {
    client.close();
    return plan;
  }
  return { client, plan };
}

/**
 * The seat, if seatd admits it within `ADMIT_DEADLINE_MS`, or "stopped" when a stop ended the launch. One admitted
 * after the deadline, when the program already runs without it, is reported failed, so seatd frees its name and its
 * scope at once. A stop after the deadline is told through what this answers.
 */
async function admitWithin(
  deps: PipeRunDeps,
  input: AdmitInput,
): Promise<Admitted | Unanswered | "stopped" | undefined> {
  let isLate = false;
  const stopped = Promise.withResolvers<void>();
  const admitting = admitSeat(deps, { ...input, isLate: () => isLate }).then(async (admitted) => {
    if (isLate && admitted !== undefined && admitted !== "stopped") {
      const reason = `seatd did not admit the seat within ${ADMIT_DEADLINE_MS} ms, so the program runs without it`;
      await report(admitted.client, admitted.plan, { kind: "failed", reason });
      admitted.client.close();
    }
    if (admitted === "stopped") {
      stopped.resolve();
    }
    return admitted;
  });
  const deadline = deps.sleep(ADMIT_DEADLINE_MS).then(() => "late" as const);
  const first = await Promise.race([admitting, deadline]);
  if (first === "late") {
    isLate = true;
    sayUnseated(deps, {
      isLate: () => false,
      because: `seatd did not admit the seat within ${ADMIT_DEADLINE_MS} ms`,
    });
    return { stopped: stopped.promise };
  }
  return first;
}

/** Ends the program as a stop signal would once the seat it was started without is stopped. */
function endedByStop(deps: PipeRunDeps, { stopped }: Unanswered): PipeRunDeps {
  return {
    ...deps,
    onSignal: (forward: (signal: string) => void): (() => void) => {
      void stopped
        .then(() => forward("SIGTERM"))
        .catch((error: unknown) => {
          deps.err(`seatd-pipe: the program could not be ended: ${String(error)}`);
        });
      return deps.onSignal(forward);
    },
  };
}

/** A scoped launch waits for the caller to confirm this launcher and source before starting the child. */
async function isCleared(deps: PipeLaunchDeps): Promise<boolean> {
  const source = deps.env[SEATD_VARIABLE.managedSource.current];
  if (source === undefined || source.length === 0 || deps.launcher === undefined) {
    return false;
  }
  const expected = new TextEncoder().encode(`${deps.launcher.pid}:${source}`);
  let offset = 0;
  for await (const chunk of deps.callerInput()) {
    for (const byte of chunk) {
      if (expected[offset] !== byte) {
        return false;
      }
      offset += 1;
    }
  }
  return offset === expected.length;
}

export type { AdmitInput, Admitted };
export { ADMIT_DEADLINE_MS, admitWithin, endedByStop, isCleared };
