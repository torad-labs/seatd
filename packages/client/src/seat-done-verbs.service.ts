import type { Result } from "@seatd/protocol/protocol-result";
import { type DoneResult, SEAT_DONE_CAPABILITY } from "@seatd/protocol/verb-done";
import type { SeatResult } from "@seatd/protocol/verb-seat-result";
import { type ClientFailure, refusedFailure } from "./client-failure.ts";
import type { DoneRequest, ResultRequest, SeatDoneClientVerbs } from "./seat-done-verbs.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import { argsOf } from "./verb-arguments.policy.ts";

/** What a call answers when the daemon does not serve `done` and `result`: it is never sent. */
function tooOld<Value>(): Promise<Result<Value, ClientFailure>> {
  return Promise.resolve({
    ok: false,
    error: refusedFailure(
      "MALFORMED",
      `daemon-too-old: the daemon does not advertise ${SEAT_DONE_CAPABILITY}`,
    ),
  });
}

/** `done` and `result` are never sent to a daemon whose hello lacks `seat-done`, which does not know them. */
function seatDoneVerbsOf(connection: SeatdConnection): SeatDoneClientVerbs {
  const isServed = (): boolean => connection.hello.capabilities.includes(SEAT_DONE_CAPABILITY);
  return {
    done: (request: DoneRequest): Promise<Result<DoneResult, ClientFailure>> => {
      if (!isServed()) {
        return tooOld();
      }
      return connection.sendVerb("done", argsOf({ result: request.result, workId: request.workId }));
    },
    result: (request: ResultRequest): Promise<Result<SeatResult, ClientFailure>> => {
      if (!isServed()) {
        return tooOld();
      }
      return connection.sendVerb("result", argsOf({ seat: request.seat, episode: request.episode }));
    },
  };
}

export { seatDoneVerbsOf };
