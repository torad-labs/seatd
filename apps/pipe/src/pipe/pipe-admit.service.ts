import type { SeatdClient } from "@seatd/client/seatd-client";
import { SEAT_CLASSIFICATION_CAPABILITY } from "@seatd/protocol/seat-classification";
import {
  PIPE_SEATS_CAPABILITY,
  PIPE_SWAP_REPORTS_CAPABILITY,
  pipeSpawnArgumentsOf,
} from "@seatd/protocol/verb-pipe-seat";
import { type PipeSpawnResult, readPipeSpawnResult } from "@seatd/protocol/verb-pipe-seat-results";
import { hostSessionOf } from "./pipe-host-session.policy.ts";
import type { PipeOptions } from "./pipe-options.policy.ts";
import { report } from "./pipe-registration.service.ts";
import type { PipeRunDeps } from "./pipe-run.types.ts";

/*
 * Seat admission for `seatd-pipe`: connects to `seatd` within `ADMIT_DEADLINE_MS` and asks for a `pipeSpawn` plan.
 * When `seatd` cannot admit a seat, returns undefined so the caller's program still runs unseated, and the launcher
 * says why in one plain line on its error output. It says it once: the deadline's line is the only one when seatd
 * answers after the program has started without a seat.
 */

/** How long seatd has to admit the seat before the program runs without one. */
const ADMIT_DEADLINE_MS = 5000;

/** A seat seatd admitted: the connection it was admitted on and the plan to start the program by. */
interface Admitted {
  readonly client: SeatdClient;
  readonly plan: PipeSpawnResult;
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

async function planOn(
  deps: PipeRunDeps,
  input: AdmitInput & { readonly client: SeatdClient; isLate(): boolean },
): Promise<PipeSpawnResult | undefined> {
  const { options, executable, client, isLate } = input;
  if (!client.hasCapability(PIPE_SEATS_CAPABILITY)) {
    sayUnseated(deps, { isLate, because: "this seatd runs no pipe seats" });
    return undefined;
  }
  if (!client.hasCapability(PIPE_SWAP_REPORTS_CAPABILITY)) {
    sayUnseated(deps, { isLate, because: "this seatd takes no swap reports" });
    return undefined;
  }
  const seat =
    options.name ?? (await deps.nameFor({ program: options.program ?? lastOf(executable), client }));
  let placement = {};
  if (options.group !== undefined) {
    placement = { group: options.group };
  }
  const hasClassification =
    options.kind !== undefined || options.isEphemeral === true || options.tags !== undefined;
  if (hasClassification && !client.hasCapability(SEAT_CLASSIFICATION_CAPABILITY)) {
    deps.err(
      `seatd-pipe: this seatd does not advertise ${SEAT_CLASSIFICATION_CAPABILITY}; omitting --kind/--ephemeral/--tag for seat ${seat}`,
    );
  } else if (hasClassification) {
    placement = {
      ...placement,
      ...(options.kind !== undefined && { kind: options.kind }),
      ...(options.isEphemeral === true && { isEphemeral: true }),
      ...(options.tags !== undefined && { tags: options.tags }),
    };
  }
  const planned = await client.call("pipeSpawn", {
    args: pipeSpawnArgumentsOf({
      ...placement,
      seat,
      provider: executable,
      workDir: deps.cwd,
      extraArgs: options.args,
      adopt: undefined,
      hostSession: hostSessionOf(deps.env),
    }),
    read: readPipeSpawnResult,
  });
  if (!planned.ok) {
    sayUnseated(deps, { isLate, because: `seatd refused the seat ${seat}: ${planned.error.reason}` });
    return undefined;
  }
  return planned.value;
}

async function admitSeat(
  deps: PipeRunDeps,
  input: AdmitInput & { isLate(): boolean },
): Promise<Admitted | undefined> {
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
  if (plan === undefined) {
    client.close();
    return undefined;
  }
  return { client, plan };
}

/**
 * The seat, if seatd admits it within `ADMIT_DEADLINE_MS`. One admitted after the deadline, when the program already
 * runs without it, is reported failed, so seatd frees its name and its scope at once.
 */
async function admitWithin(deps: PipeRunDeps, input: AdmitInput): Promise<Admitted | undefined> {
  let isLate = false;
  const admitting = admitSeat(deps, { ...input, isLate: () => isLate }).then(async (admitted) => {
    if (isLate && admitted !== undefined) {
      const reason = `seatd did not admit the seat within ${ADMIT_DEADLINE_MS} ms, so the program runs without it`;
      await report(admitted.client, admitted.plan, { kind: "failed", reason });
      admitted.client.close();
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
    return undefined;
  }
  return first;
}

export type { AdmitInput, Admitted };
export { ADMIT_DEADLINE_MS, admitWithin };
