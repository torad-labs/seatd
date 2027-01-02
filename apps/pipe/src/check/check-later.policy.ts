import { givenAt, readAt } from "./check-events.policy.ts";
import { information, type Judging, measured, sentOf, unanswered } from "./check-measure.policy.ts";
import type { Measure } from "./check-result.types.ts";
import { type AgentStep, stepAt } from "./check-steps.policy.ts";
import type { SentMessage } from "./check-timeline.types.ts";
import { seconds } from "./check-waiting.policy.ts";
import { wentOnWithout } from "./check-went-on.policy.ts";

/*
 * The later message: was it given to the agent, and read. seatd's part is giving it, measured from Desktop sending
 * it. Reading it is the agent's: an idle agent reads at once, so after a turn the read is measured from the send;
 * an agent mid-turn reads when the step it was in ends, so a mid-turn read is measured from that step's end, and its
 * time from the send is shown for information only. So a command or thought of the agent's own fails nothing by its
 * length, once it ended. A read that does not follow the step's end within its bound fails: after a model step that
 * chose no call the agent is idle, so that bound is the short `readAfterUpdateMs`. So does a read that comes only after
 * the agent went on without the message, to its next model step, its reply or the turn's end
 * (`check-went-on.policy.ts`). A thought that had not ended when the check stopped watching is in no transcript, as an
 * agent the translator left stuck is, so there the read is measured from when the message was given.
 */

const GIVEN = "given to the agent";
const READ = "read by the agent";

function neverSent(judging: Judging, read: { readonly boundMs: number }): readonly Measure[] {
  const note = judging.run.stopped ?? "the later message was never sent";
  return [
    unanswered(GIVEN, { boundMs: judging.check.bounds.givenMs, note }),
    unanswered(READ, { boundMs: read.boundMs, note }),
  ];
}

function givenMeasure(
  judging: Judging,
  input: { readonly later: SentMessage; readonly sent: number },
): Measure {
  return measured(judging, {
    name: GIVEN,
    start: input.sent,
    end: givenAt(judging.timeline, input.later),
    boundMs: judging.check.bounds.givenMs,
  });
}

/** After a turn: given, and read, each from the send. */
function laterMessage(judging: Judging, later: SentMessage | undefined): readonly Measure[] {
  const { bounds } = judging.check;
  const sent = sentOf(judging.timeline, later);
  if (later === undefined || sent === undefined) {
    return neverSent(judging, { boundMs: bounds.readMs });
  }
  return [
    givenMeasure(judging, { later, sent }),
    measured(judging, {
      name: READ,
      start: sent,
      end: readAt(judging.timeline, { message: later, rule: judging.check.read }),
      boundMs: bounds.readMs,
    }),
  ];
}

/** The read's time from where it is measured: the end of the agent's step, or the moment it was given. */
function readTime(
  judging: Judging,
  input: { readonly given: number; readonly read: number | undefined; readonly step: AgentStep | undefined },
): Measure {
  const { afterStepMs, readAfterUpdateMs } = judging.check.bounds;
  const { step } = input;
  const isReadInStep =
    step !== undefined && input.read !== undefined && input.read < (step.endAt ?? Number.POSITIVE_INFINITY);
  if (step === undefined || isReadInStep) {
    return measured(judging, {
      name: "read after it was given",
      start: input.given,
      end: input.read,
      boundMs: afterStepMs,
    });
  }
  const name = `read after the agent's ${JSON.stringify(step.title)} ended`;
  if (step.endAt === undefined) {
    const note = `the agent's ${JSON.stringify(step.title)} had not ended when the check stopped watching`;
    return unanswered(name, { boundMs: afterStepMs, note });
  }
  let boundMs = afterStepMs;
  if (!step.isCall) {
    boundMs = readAfterUpdateMs;
  }
  return measured(judging, { name, start: step.endAt, end: input.read, boundMs });
}

/**
 * The read of a message given at `given`: within its bound of where it is measured, and before the agent went on
 * without it (`check-went-on.policy.ts`). A read that came only after the agent's next step, its reply or the turn's
 * end fails, saying which.
 */
function readAfterStep(
  judging: Judging,
  input: { readonly given: number; readonly read: number | undefined; readonly later: SentMessage },
): Measure {
  const step = stepAt(judging.timeline, { given: input.given, check: judging.check });
  const measure = readTime(judging, { ...input, step });
  const wentOn = wentOnWithout(judging, { ...input, step });
  if (wentOn === undefined) {
    return measure;
  }
  let note = `${wentOn.what} and the message was never read`;
  if (input.read !== undefined) {
    note = `${wentOn.what} ${seconds(input.read - wentOn.at)} before it read the message`;
  }
  return { ...measure, verdict: "failed", note, waitingBehind: [] };
}

/** Mid-turn: given from the send; read from the end of the agent's step; read from the send, for information. */
function midTurnLater(judging: Judging, later: SentMessage | undefined): readonly Measure[] {
  const { bounds } = judging.check;
  const sent = sentOf(judging.timeline, later);
  if (later === undefined || sent === undefined) {
    return neverSent(judging, { boundMs: bounds.afterStepMs });
  }
  const given = givenMeasure(judging, { later, sent });
  const read = readAt(judging.timeline, { message: later, rule: judging.check.read });
  const givenAtMs = givenAt(judging.timeline, later);
  if (givenAtMs === undefined) {
    const note = "the message was never given to the agent, so it could not read it";
    return [given, unanswered("read after the agent's step ended", { boundMs: bounds.afterStepMs, note })];
  }
  return [
    given,
    readAfterStep(judging, { given: givenAtMs, read, later }),
    information(judging, { name: READ, start: sent, end: read }),
  ];
}

export { givenMeasure, laterMessage, midTurnLater, neverSent };
