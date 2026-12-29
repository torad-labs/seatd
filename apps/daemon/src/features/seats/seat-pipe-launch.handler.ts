import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { PipeSpawnArguments } from "@seatd/protocol/verb-pipe-seat";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { Principal } from "#kernel/principal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { SpawnRequest } from "./seat.types.ts";
import type { PipeAdoption, PipeLaunch, PipePlan } from "./seat-pipe-launch.port.ts";
import type { PipeLaunches } from "./seat-pipes.service.ts";

/*
 * Which launch a `pipeSpawn` is (docs/architecture.md): a new process, a process its caller runs already that this daemon
 * takes as the seat's, or one this daemon still runs as the seat, which its caller registers again.
 */

function deniedFailure(reason: string): WireFailure {
  return { code: "BACKEND_DENIED", reason };
}

/** The process the caller says it runs already, or undefined for a new launch. */
function adoptionOf(args: PipeSpawnArguments, seat: SeatName): Result<PipeAdoption | undefined, WireFailure> {
  const { adopt } = args;
  if (adopt === undefined) {
    return ok(undefined);
  }
  let scope: ScopeName | undefined;
  if (adopt.scope !== undefined) {
    const parsed = parseScopeName(adopt.scope);
    if (!parsed.ok) {
      return err({ code: "MALFORMED", reason: `adopt.scope is not a seat scope: ${adopt.scope}` });
    }
    scope = parsed.value;
  }
  return ok({
    seat,
    pid: adopt.pid,
    scope,
    token: adopt.token,
    ...(adopt.replacement !== undefined && { replacement: adopt.replacement }),
    ...(adopt.conversationSince !== undefined && { conversationSince: adopt.conversationSince }),
  });
}

/**
 * Whether the call registers again a process this daemon still runs as the seat, under its token and in its scope,
 * as a launcher does once its connection was lost and `identify` named the seat by a name a rename gave it. It
 * launches nothing, so a stopping daemon's closed admission does not refuse it.
 */
function isRegisteringHeld(pipes: Pick<PipeLaunches, "holds">, args: PipeSpawnArguments): boolean {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return false;
  }
  const adoption = adoptionOf(args, seat.value);
  return adoption.ok && adoption.value !== undefined && pipes.holds(adoption.value);
}

/**
 * The launch for the process: a new one, or the one the caller already runs, found where it says. A registration
 * again of a process this daemon still runs is the plan it runs: the seat stays as it is, under the name it is
 * called by.
 */
async function launchOf(
  pipes: PipeLaunches,
  args: PipeSpawnArguments,
  caller: {
    readonly seat: SeatName;
    readonly request?: SpawnRequest | undefined;
    readonly requester: Principal;
    readonly connectionLost?: AbortSignal | undefined;
  },
): Promise<Result<PipeLaunch | PipePlan, WireFailure>> {
  const adoption = adoptionOf(args, caller.seat);
  if (!adoption.ok) {
    return adoption;
  }
  if (adoption.value === undefined) {
    return ok(pipes.launch());
  }
  const registration = {
    ...adoption.value,
    requester: caller.requester,
    connectionLost: caller.connectionLost,
  };
  if (pipes.holds(adoption.value)) {
    const workDir = parseAbsolutePath(args.workDir);
    const held = await pipes.again(registration, {
      ...(workDir.ok && { workDir: workDir.value }),
      ...(args.hostSession !== undefined && { hostSession: args.hostSession }),
      ...(caller.request !== undefined && { request: caller.request }),
    });
    if (!held.ok) {
      return err(deniedFailure(`pipeSpawn adopt refused: ${held.error}`));
    }
    return held;
  }
  const adopted = await pipes.adopt(registration);
  if (!adopted.ok) {
    return err(deniedFailure(`pipeSpawn adopt refused: ${adopted.error}`));
  }
  return adopted;
}

export { isRegisteringHeld, launchOf };
