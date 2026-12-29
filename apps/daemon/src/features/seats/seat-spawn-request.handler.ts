import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SpawnArguments } from "@seatd/protocol/verbs-spawn-labels";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import type { Principal } from "#kernel/principal.ts";
import { launchedEpisodeField } from "#kernel/seat-id.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { SpawnRequest } from "./seat.types.ts";
import { parsePlacement } from "./seat-placement.policy.ts";
import { initialGridOf, optionalAbsolute, workDirFailure } from "./seat-refusals.handler.ts";
import type { SpawnedSeat } from "./seat-service-deps.port.ts";

/** Validates and converts wire `spawn` arguments into a domain `SpawnRequest`. */
function spawnRequestOf(
  principal: Principal,
  args: SpawnArguments,
): { readonly ok: true; readonly value: SpawnRequest } | { readonly ok: false; readonly reply: VerbReply } {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { ok: false, reply: { kind: "refused", failure: invalidSeatNameFailure(args.seat) } };
  }
  let rawWorkDir: string | undefined = args.workDir;
  if (rawWorkDir === ".") {
    rawWorkDir = undefined;
  }
  const workDir = optionalAbsolute(rawWorkDir);
  if (!workDir.ok) {
    return { ok: false, reply: { kind: "refused", failure: workDirFailure() } };
  }
  const outputLog = optionalAbsolute(args.outputLog);
  if (!outputLog.ok) {
    const failure = { code: "MALFORMED" as const, reason: "An output log must be absolute." };
    return { ok: false, reply: { kind: "refused", failure } };
  }
  const size = initialGridOf(args.initialGrid);
  if (!size.ok) {
    return { ok: false, reply: { kind: "refused", failure: size.error } };
  }
  const placement = parsePlacement(args);
  if (!placement.ok) {
    return { ok: false, reply: { kind: "refused", failure: { code: "MALFORMED", reason: placement.error } } };
  }
  const {
    seat: _seat,
    workDir: _workDir,
    outputLog: _outputLog,
    initialGrid: _grid,
    group: _group,
    limits: _limits,
    work: _work,
    ...rest
  } = args;
  return {
    ok: true,
    value: {
      ...rest,
      seat: seat.value,
      workDir: workDir.value,
      outputLog: outputLog.value,
      requester: principal,
      size: size.value,
      ...placement.value,
    },
  };
}

/** What `spawn` and `respawn` answer for the seat they started, its keys in the wire's order. */
function spawnedReply(spawned: SpawnedSeat): VerbReply {
  const { seat, pid, token, episode } = spawned;
  return { kind: "reply", result: { seat, pid, token, ...launchedEpisodeField(episode) } };
}

export { spawnedReply, spawnRequestOf };
