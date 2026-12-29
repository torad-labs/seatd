import type { Result } from "@seatd/protocol/protocol-result";
import { SUBMIT_DRAFT_CAPABILITY, type SubmitDraftResult } from "@seatd/protocol/verb-submit-draft";
import type { ClientFailure } from "./client-failure.ts";
import { tooOld } from "./launch-capabilities.service.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import type { SubmitDraftClientVerbs, SubmitDraftRequest } from "./submit-draft-verbs.types.ts";
import { argsOf } from "./verb-arguments.policy.ts";

/**
 * `submitDraft` is never sent to a daemon whose hello lacks `submit-draft`: such a daemon does not know the verb, and
 * the caller learns why by name before anything reaches the seat.
 */
function submitDraftVerbsOf(connection: SeatdConnection): SubmitDraftClientVerbs {
  return {
    submitDraft: (request: SubmitDraftRequest): Promise<Result<SubmitDraftResult, ClientFailure>> => {
      if (!connection.hello.capabilities.includes(SUBMIT_DRAFT_CAPABILITY)) {
        return tooOld(SUBMIT_DRAFT_CAPABILITY);
      }
      return connection.sendVerb("submitDraft", argsOf({ seat: request.seat, draft: request.draft }));
    },
  };
}

export { submitDraftVerbsOf };
