import {
  type ClientFailure,
  protocolFailure,
  refusedFailure,
  transportFailure,
} from "@seatd/client/client-failure";
import { ProgramClientError } from "@seatd/client/program-exchange";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { ERROR_CODE } from "@seatd/protocol/error-codes";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";

/*
 * The program calls `list` and `stop` make beside their seat verbs. The program client throws its failures; here they
 * are the values the seat verbs answer with, so a command reports or retries both the same way.
 */

function failureFrom(error: ProgramClientError): ClientFailure {
  switch (error.code) {
    case "refused":
      return refusedFailure(ERROR_CODE.backendDenied, error.message);
    case "protocol":
      return protocolFailure(error.message);
    default:
      return transportFailure(error.message);
  }
}

async function answerOf<Value>(call: Promise<Value>): Promise<Result<Value, ClientFailure>> {
  try {
    return ok(await call);
  } catch (error: unknown) {
    if (error instanceof ProgramClientError) {
      return err(failureFrom(error));
    }
    throw error;
  }
}

/** The ids of the daemon's program runs, or why it did not list them. */
async function programIdsOf(client: SeatdClient): Promise<Result<readonly string[], ClientFailure>> {
  const listed = await answerOf(client.listPrograms());
  if (!listed.ok) {
    return listed;
  }
  const ids: unknown = listed.value;
  if (!(Array.isArray(ids) && ids.every((id: unknown): id is string => typeof id === "string"))) {
    return err(protocolFailure("the program roster is not a list of ids"));
  }
  return ok(ids);
}

/** Cancels the program run `id`, or says why it was not. */
async function cancelProgram(client: SeatdClient, id: string): Promise<Result<undefined, ClientFailure>> {
  const cancelled = await answerOf(client.stopProgram({ id }));
  if (!cancelled.ok) {
    return cancelled;
  }
  return ok(undefined);
}

export { cancelProgram, programIdsOf };
