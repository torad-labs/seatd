import type { Result } from "@seatd/protocol/protocol-result";
import { type DoneResult, SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import type { SeatResult } from "@seatd/protocol/verb-seat-result";
import type { ClientFailure } from "./client-failure.ts";
import { tooOld } from "./launch-capabilities.service.ts";
import type { DoneRequest, ResultRequest, SeatDoneClientVerbs } from "./seat-done-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import { argsOf } from "./verb-arguments.policy.ts";

/** `done` and `result` are never sent to a daemon whose hello lacks `seat-done`, which does not know them. */
function seatDoneVerbsOf(connection: SeatdConnection): SeatDoneClientVerbs {
  const isServed = (): boolean => connection.hello.capabilities.includes(SEAT_DONE_CAPABILITY);
  return {
    done: (request: DoneRequest): Promise<Result<DoneResult, ClientFailure>> => {
      if (!isServed()) {
        return tooOld(SEAT_DONE_CAPABILITY);
      }
      return connection.sendVerb("done", argsOf({ result: request.result, workId: request.workId }));
    },
    result: (request: ResultRequest): Promise<Result<SeatResult, ClientFailure>> => {
      if (!isServed()) {
        return tooOld(SEAT_DONE_CAPABILITY);
      }
      return connection.sendVerb("result", argsOf({ seat: request.seat, episode: request.episode }));
    },
  };
}

export { seatDoneVerbsOf };
