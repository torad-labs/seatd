import type { Exit, Fields } from "@seatd/program/reactions";
import { buildAwakeableCut, evalArguments } from "./microstep.policy.ts";
import { issue } from "./proposal-issue.policy.ts";
import type { Admission, Cut } from "./reactions.types.ts";

interface Submission {
  readonly id: string;
  readonly seq: number;
  readonly at: number;
  readonly intent: Extract<Exit, { kind: "request" }>;
  readonly eventPayload: Fields;
}

/** Record and dispatch in the same cut. The correlation key is part of the request fingerprint. */
function issueReply(admission: Admission, before: Cut, options: Submission): Cut {
  const { seq, id, at, intent, eventPayload } = options;
  const { reply } = intent;
  if (!reply) {
    throw new Error("Missing submission return port");
  }
  const values = before.values ?? {};
  const armed = buildAwakeableCut(
    admission,
    { ...before, values },
    { seq, id, at, eventPayload, intent: reply.wake },
  );
  const record = Object.values(armed.awakeables ?? {}).find(
    (entry) => !Object.hasOwn(before.awakeables ?? {}, entry.token),
  );
  if (!record) {
    throw new Error("Return port already armed");
  }
  const args = evalArguments(intent.reads, intent.payload, { values, eventPayload });
  args[reply.field] = record.token;
  const issued = issue(admission, before, { seq, id, action: intent.action, arguments: args, after: [] });
  if (!issued.request) {
    return issued;
  }
  const { operation, action } = issued.request;
  const submission = { operation, action, accepted: reply.accepted };
  return { ...issued, awakeables: { ...before.awakeables, [record.token]: { ...record, submission } } };
}

/** Only the matching authenticated acknowledgement opens the one-shot return port. */
function acknowledge(cut: Cut): Cut {
  const pending = Object.values(cut.awakeables ?? {}).find(
    (entry) =>
      entry.status === "pending" &&
      entry.submission?.operation === cut.request?.operation &&
      entry.submission !== undefined,
  );
  if (!pending?.submission) {
    return cut;
  }
  if (pending.submission.action !== cut.request?.action) {
    throw new Error("Mismatched submission issuer");
  }
  if (cut.event === pending.submission.accepted) {
    return { ...cut, phase: "waiting" };
  }
  return { ...cut, awakeables: { ...cut.awakeables, [pending.token]: { ...pending, status: "cancelled" } } };
}

export { acknowledge, issueReply };
