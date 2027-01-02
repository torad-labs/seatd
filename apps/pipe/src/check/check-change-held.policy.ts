import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { shownCards } from "./check-card.policy.ts";
import { answeredAt, answerSeen, givenAt, readAt, requestSent, seenAfter } from "./check-events.policy.ts";
import { counted, type Judging, measured, sentOf, unanswered } from "./check-measure.policy.ts";
import { shownModel } from "./check-model.policy.ts";
import type { Measure, SentChange } from "./check-result.types.ts";
import type { Observation, SentMessage, SentRequest } from "./check-timeline.types.ts";
import { seconds } from "./check-waiting.policy.ts";

/*
 * What a change of model is held to when the agent has work running. An agent such as `agy` takes its model only as it
 * starts, and one conversation has one of it, so the change is made once that work has ended:
 * - Desktop is sent the card of the change (`check-card.policy.ts`), naming the model picked as the person's picker
 *   shows it, within the person's "promptly" of the request, so the wait is never silent;
 * - each request is answered with success no sooner than the work ended, and promptly after it: after the turn the
 *   agent still ran then, where the timeline shows one, since the agent is not at rest until that ends, or after the
 *   moment the question itself names as the agent's rest. A refusal fails, with its words;
 * - the message sent after the change is held: the agent is not given it before the change is answered, is given it
 *   promptly after, and reads it within its bound of being given.
 * Desktop's lines are dated as the check read them and the driver witness as the translator kept it, so two of them
 * count as one moment within `sameMomentMs`.
 */

const SHOWN = "the change shown as waiting";
const HELD = "held until the change was answered";
const GIVEN = "given to the agent once the change was answered";
const READ = "read after it was given";
const UNSENT = "the change was never sent";
const NOT_ENDED = "the work it waits behind had not ended when the check stopped watching";

/** The requests of a change, each by the name the report gives its answer. */
function requestsOf(change: SentChange): readonly { readonly name: string; readonly request: SentRequest }[] {
  const requests = [{ name: "model change answered", request: change.modelRequest }];
  if (change.effortRequest !== undefined) {
    requests.push({ name: "effort change answered", request: change.effortRequest });
  }
  return requests;
}

/** Desktop is sent the card of the change, naming the model picked, within the person's "promptly" of the request. */
function shownWaiting(judging: Judging, change: SentChange): Measure {
  const { timeline, check, run } = judging;
  const boundMs = check.bounds.answerMs;
  const asked = requestSent(timeline, change.modelRequest);
  if (asked === undefined) {
    return unanswered(SHOWN, { boundMs, note: run.stopped ?? UNSENT });
  }
  const named = `model ${shownModel(timeline, change.model)}`;
  const card = shownCards(seenAfter(timeline, asked)).find(({ question }) => question.includes(named));
  return measured(judging, { name: SHOWN, start: asked.at, end: card?.shown.at, boundMs });
}

/** A refused request, as a measure that failed with the refusal's words; nothing for one that was not refused. */
function refusalOf(
  { timeline }: Judging,
  { name, request }: { readonly name: string; readonly request: SentRequest },
): Measure | undefined {
  const response = recordField(answerSeen(timeline, request.requestId)?.record, "response");
  if (response?.subtype !== "error") {
    return undefined;
  }
  const note = `refused: ${JSON.stringify(stringField(response, "error") ?? "no reason given")}`;
  return counted(name, { verdict: "failed", note });
}

/** The refusals of a change: all that is judged of its answer where the work it met is not the scenario's. */
function changeRefusals(judging: Judging, change: SentChange): readonly Measure[] {
  return requestsOf(change).flatMap((asked) => {
    const refusal = refusalOf(judging, asked);
    if (refusal === undefined) {
      return [];
    }
    return [refusal];
  });
}

function isTurnEnd({ source, record }: Observation): boolean {
  if (source === "driver") {
    return record.kind === "turn" && record.status === "ended";
  }
  return source === "desktopOut" && record.type === "result";
}

/** When the agent came to rest after its work ended: the end of the last turn it ran from there until `until`. */
function restAt(
  timeline: readonly Observation[],
  span: { readonly endedAt: number; readonly until: number },
): number {
  const ends = timeline
    .filter((seen) => isTurnEnd(seen) && seen.at > span.endedAt && seen.at <= span.until)
    .map(({ at }) => at);
  return Math.max(span.endedAt, ...ends);
}

/** When the work a change waited behind ended, and when the agent was at rest after it, where the question says. */
interface WorkOver {
  readonly endedAt: number | undefined;
  readonly restedAt?: number | undefined;
}

/** One request of a change that waited: answered with success, no sooner than the work ended, and promptly after. */
function madeMeasure(
  judging: Judging,
  input: WorkOver & { readonly name: string; readonly request: SentRequest },
): Measure {
  const { timeline, check, run } = judging;
  const { name, request, endedAt } = input;
  const boundMs = check.bounds.answerMs;
  const { sameMomentMs } = check.times;
  if (requestSent(timeline, request) === undefined) {
    return unanswered(name, { boundMs, note: run.stopped ?? UNSENT });
  }
  const refusal = refusalOf(judging, input);
  if (refusal !== undefined) {
    return refusal;
  }
  const answered = answeredAt(timeline, request.requestId);
  if (endedAt === undefined && answered === undefined) {
    return unanswered(name, { boundMs, note: NOT_ENDED });
  }
  if (endedAt === undefined) {
    return counted(name, { verdict: "failed", note: "answered, with that work never seen to end" });
  }
  if (answered !== undefined && answered < endedAt - sameMomentMs) {
    const note = `answered ${seconds(endedAt - answered)} before the work it waits behind had ended`;
    return counted(name, { verdict: "failed", note });
  }
  const until = (answered ?? run.endAt) + sameMomentMs;
  const rested = input.restedAt ?? restAt(timeline, { endedAt, until });
  let end: number | undefined;
  if (answered !== undefined) {
    end = Math.max(answered, rested);
  }
  return measured(judging, { name, start: rested, end, boundMs });
}

/** The answers to a change that waited for work which ended at `endedAt`, as Desktop was told. */
function changeMade(judging: Judging, input: WorkOver & { readonly change: SentChange }): readonly Measure[] {
  const { endedAt, restedAt } = input;
  return requestsOf(input.change).map((asked) => madeMeasure(judging, { ...asked, endedAt, restedAt }));
}

/** When the change was answered: the last of its requests' answers; undefined while one of them has none. */
function changeAnsweredAt(timeline: readonly Observation[], change: SentChange): number | undefined {
  const requests = requestsOf(change);
  const answers = requests
    .map(({ request }) => answeredAt(timeline, request.requestId))
    .filter((at): at is number => at !== undefined);
  if (answers.length < requests.length) {
    return undefined;
  }
  return Math.max(...answers);
}

/** Whether the agent was given the message only once the change was answered. */
function heldMeasure(span: {
  readonly answered: number | undefined;
  readonly given: number | undefined;
  readonly sameMomentMs: number;
}): Measure {
  const { answered, given } = span;
  if (given !== undefined && answered === undefined) {
    return counted(HELD, { verdict: "failed", note: "given to the agent, and the change never answered" });
  }
  if (given !== undefined && answered !== undefined && given < answered - span.sameMomentMs) {
    const note = `given to the agent ${seconds(answered - given)} before the change was answered`;
    return counted(HELD, { verdict: "failed", note });
  }
  return counted(HELD, { verdict: "passed", note: "not given to the agent before" });
}

/**
 * The message sent after a change that waits: held until the change is answered, given promptly then (or as it is
 * sent, when the person sent it after), and read within its bound of being given.
 */
function heldMessage(
  judging: Judging,
  input: { readonly later: SentMessage | undefined; readonly change: SentChange },
): readonly Measure[] {
  const { timeline, check, run } = judging;
  const { givenMs, readMs } = check.bounds;
  const { later } = input;
  const sent = sentOf(timeline, later);
  if (later === undefined || sent === undefined) {
    const note = run.stopped ?? "the message after the change was never sent";
    return [unanswered(GIVEN, { boundMs: givenMs, note }), unanswered(READ, { boundMs: readMs, note })];
  }
  const answered = changeAnsweredAt(timeline, input.change);
  const given = givenAt(timeline, later);
  let wasGiven = unanswered(GIVEN, { boundMs: givenMs, note: "the change was never answered" });
  if (answered !== undefined) {
    const start = Math.max(answered, sent);
    let end: number | undefined;
    if (given !== undefined) {
      end = Math.max(given, start);
    }
    wasGiven = measured(judging, { name: GIVEN, start, end, boundMs: givenMs });
  }
  let wasRead = unanswered(READ, { boundMs: readMs, note: "the agent was never given the message" });
  if (given !== undefined) {
    const end = readAt(timeline, { message: later, rule: check.read });
    wasRead = measured(judging, { name: READ, start: given, end, boundMs: readMs });
  }
  return [heldMeasure({ answered, given, sameMomentMs: check.times.sameMomentMs }), wasGiven, wasRead];
}

export { changeMade, changeRefusals, heldMessage, requestsOf, shownWaiting };
