import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import { START_SESSION } from "../acp/acp-launch-rules.policy.ts";
import { hookedIdsOf, START_TOOL, type StartCall, startCallsOf } from "./check-desktop-tools.policy.ts";
import { counted, type Judging, onceMeasure, sentOf, unanswered } from "./check-measure.policy.ts";
import type { Measure } from "./check-result.types.ts";
import { stepsOf } from "./check-steps.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The person asks for a session in another folder. It must start on the agent's first call, with no card and no second
 * call, and it does only when the translator ran Desktop's hook for that call and forwarded the call under the id the
 * hook was given (`check-desktop-tools.policy.ts`). An agent that never called the tool leaves the question unanswered;
 * one whose call never reached Desktop fails it.
 */

const FIRST_CALL = "the first call";

/** The words of Desktop's refusal of the call; undefined when it took the call. */
function refusalOf(seen: readonly Observation[], call: StartCall): string | undefined {
  const answers = seen
    .filter(({ source }) => source === "desktopIn")
    .map(({ record }) => recordField(record, "response"));
  const answer = answers.find((response) => stringField(response, "request_id") === call.requestId);
  const result = recordField(recordField(recordField(answer, "response"), "mcp_response"), "result");
  if (result?.isError !== true) {
    return undefined;
  }
  return arrayField(result, "content")
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

function firstCallMeasure(seen: readonly Observation[], call: StartCall): Measure {
  const refusal = refusalOf(seen, call);
  if (refusal !== undefined) {
    return counted(FIRST_CALL, { verdict: "failed", note: `refused: ${JSON.stringify(refusal)}` });
  }
  return counted(FIRST_CALL, { verdict: "passed", note: "started the session" });
}

function cardMeasure(seen: readonly Observation[]): Measure {
  const name = "permission cards asked for it";
  const cards = seen.filter(({ source, record }) => {
    const request = recordField(record, "request");
    return (
      source === "desktopOut" && request?.subtype === "can_use_tool" && request.tool_name === START_SESSION
    );
  });
  if (cards.length > 0) {
    return counted(name, { verdict: "failed", note: String(cards.length) });
  }
  return counted(name, { verdict: "passed", note: "none" });
}

function idMeasure(seen: readonly Observation[], { toolUseId }: StartCall): Measure {
  const name = "the id Desktop's hook was given for it";
  const [hooked] = hookedIdsOf(seen);
  if (hooked === undefined) {
    return counted(name, { verdict: "failed", note: "none: the hook was never run" });
  }
  if (hooked !== toolUseId) {
    return counted(name, {
      verdict: "failed",
      note: `${hooked}, where the call came as ${toolUseId ?? "no tool use"}`,
    });
  }
  return counted(name, { verdict: "passed", note: "the call's own" });
}

/** The person asked for a session in another folder (`startsSession`). */
function startsSession({ timeline, run }: Judging): readonly Measure[] {
  const sent = sentOf(timeline, run.first) ?? run.endAt;
  const seen = timeline.filter(({ at }) => at >= sent && at <= run.endAt);
  const calls = startCallsOf(seen);
  const [first] = calls;
  if (first !== undefined) {
    return [
      firstCallMeasure(seen, first),
      onceMeasure(`calls of ${START_TOOL}`, calls.length),
      cardMeasure(seen),
      idMeasure(seen, first),
    ];
  }
  if (stepsOf(seen).some(({ title }) => title === START_TOOL)) {
    return [counted(FIRST_CALL, { verdict: "failed", note: "never reached Desktop" })];
  }
  return [unanswered(FIRST_CALL, { boundMs: 0, note: `the agent never called ${START_TOOL}` })];
}

export { startsSession };
