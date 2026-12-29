import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SeatRenameArguments } from "@seatd/protocol/verb-seat-rename";
import { invalidSeatNameFailure, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import { parseSeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { SeatRenameFailure, SeatRenaming } from "./seat-renaming.port.ts";

/** What `seatRename` takes from the root: the renaming composition joins. Absent, the daemon renames nothing. */
interface NamesVerbPorts {
  readonly names?: SeatRenaming | undefined;
}

function renameRefusal(failure: SeatRenameFailure): WireFailure {
  switch (failure.kind) {
    case "seatGone":
      return seatUnknownFailure(failure.seat);
    case "notRunning":
      return {
        code: "BACKEND_DENIED",
        reason: `seat ${failure.seat} is ${failure.state}: only a running or declared seat is renamed`,
      };
    case "pipeSeat":
      return {
        code: "BACKEND_DENIED",
        reason: `seat ${failure.seat} is a pipe seat, which follows no session's name: its caller names it`,
      };
    case "nameTaken":
      return { code: "DECLARATION_EXISTS", reason: `seat name already in use: ${failure.name}` };
    case "malformed":
    case "nameRefused":
      return { code: "MALFORMED", reason: failure.reason };
    default: {
      const unreachable: never = failure;
      throw new Error(`unhandled rename refusal: ${JSON.stringify(unreachable)}`);
    }
  }
}

async function runSeatRename(
  context: VerbContext<NamesVerbPorts>,
  args: SeatRenameArguments,
): Promise<VerbReply> {
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const to = parseSeatName(args.to);
  if (!to.ok) {
    return {
      kind: "refused",
      failure: { code: "MALFORMED", reason: `not a seat name: ${JSON.stringify(args.to)}` },
    };
  }
  const { names } = context.features;
  if (names === undefined) {
    return { kind: "refused", failure: { code: "BACKEND_DENIED", reason: "this daemon renames no seat" } };
  }
  const renamed = await names.rename(seat.value, { to: to.value, cause: "caller" });
  if (!renamed.ok) {
    return { kind: "refused", failure: renameRefusal(renamed.error) };
  }
  const { value } = renamed;
  return {
    kind: "reply",
    result: { seat: value.to, from: value.from, launchedAs: value.seat, sessionNamed: value.isSessionNamed },
  };
}

export interface NamesVerbs {
  readonly seatRename: VerbHandler<SeatRenameArguments, VerbReply>;
}

/** `seatRename` (docs/architecture.md section 5): a seat called by a new name while its process runs. */
export function namesVerbs(features: NamesVerbPorts): NamesVerbs {
  return { seatRename: handlerOf(features, { run: runSeatRename }) };
}
