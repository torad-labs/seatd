import type { SeatdClient } from "@seatd/client/seatd-client";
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
 * When `seatd` cannot admit a seat in time, returns undefined so the caller's program still runs unseated.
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

function lastOf(path: string): string {
  return path.split("/").findLast((part) => part.length > 0) ?? path;
}

async function planOn(
  deps: PipeRunDeps,
  input: AdmitInput & { readonly client: SeatdClient },
): Promise<PipeSpawnResult | undefined> {
  const { options, executable, client } = input;
  if (!client.hasCapability(PIPE_SEATS_CAPABILITY)) {
    deps.err("seatd-pipe: this seatd runs no pipe seats; the program runs without a seat");
    return undefined;
  }
  if (!client.hasCapability(PIPE_SWAP_REPORTS_CAPABILITY)) {
    deps.err("seatd-pipe: this seatd takes no swap reports; the program runs without a seat");
    return undefined;
  }
  const seat =
    options.name ?? (await deps.nameFor({ program: options.program ?? lastOf(executable), client }));
  let placement = {};
  if (options.group !== undefined) {
    placement = { group: options.group };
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
    deps.err(
      `seatd-pipe: seatd refused the seat ${seat}: ${planned.error.reason}; the program runs without a seat`,
    );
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
    if (!input.isLate()) {
      deps.err(`seatd-pipe: seatd is not reachable (${connected.error}); the program runs without a seat`);
    }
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
    deps.err(
      `seatd-pipe: seatd did not admit the seat within ${ADMIT_DEADLINE_MS} ms; the program runs without a seat`,
    );
    return undefined;
  }
  return first;
}

export type { AdmitInput, Admitted };
export { ADMIT_DEADLINE_MS, admitWithin };
