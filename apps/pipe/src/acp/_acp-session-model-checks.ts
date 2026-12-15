import contract from "../../../../fixtures/desktop-cli-protocol/protocol-contract.json" with { type: "json" };
import { cliFrameKeyOf } from "../pipe/pipe-protocol-corpus.policy.ts";
import { agentReplies, frameKeyOf } from "./_acp-model-world.ts";
import type { ModelRun } from "./_acp-session-model.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The protocol invariants of the session model, checked after every operation (the ones that must hold at every
 * moment) and once more at the end (all of them). A violation names its invariant and a subject (the Desktop subtype,
 * agent method or frame it concerns), so a known one can be named as an exception and any other still fails.
 */

const INVARIANTS = [
  "a Desktop control request is answered at most once",
  "a Desktop control request is answered by the end",
  "no answer names a request Desktop never sent",
  "an agent request is answered at most once",
  "an agent request is answered by the end",
  "every frame Desktop is sent is in the contract",
  "every control request sent to Desktop has an id of its own",
  "the session settles after its input closes, without rejecting",
  "nothing is written after the session settles",
] as const;
type Invariant = (typeof INVARIANTS)[number];

interface Violation {
  readonly invariant: Invariant;
  readonly subject: string;
}

const CLI_FRAMES: ReadonlySet<string> = new Set(contract.cli_to_app_frames);
const CLI_CONTROLS: ReadonlySet<string> = new Set(contract.cli_to_app_control_requests);

function countBy(keys: readonly string[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function linesOfType(emitted: readonly JsonRecord[], type: string): readonly JsonRecord[] {
  return emitted.filter((line) => stringField(line, "type") === type);
}

function desktopReplyViolations(run: ModelRun, isEnd: boolean): readonly Violation[] {
  const answered = countBy(
    linesOfType(run.world.harness.emitted, "control_response").map(
      (line) => stringField(recordField(line, "response"), "request_id") ?? "",
    ),
  );
  const found: Violation[] = [];
  for (const [id, subtype] of run.desktopRequests) {
    const count = answered.get(id) ?? 0;
    if (count > 1) {
      found.push({ invariant: "a Desktop control request is answered at most once", subject: subtype });
    } else if (isEnd && count === 0) {
      found.push({ invariant: "a Desktop control request is answered by the end", subject: subtype });
    }
  }
  for (const id of answered.keys()) {
    if (!run.desktopRequests.has(id)) {
      found.push({ invariant: "no answer names a request Desktop never sent", subject: id });
    }
  }
  return found;
}

function agentReplyViolations(run: ModelRun, isEnd: boolean): readonly Violation[] {
  const answered = countBy(agentReplies(run.world).map((reply) => String(reply.id)));
  const found: Violation[] = [];
  for (const [id, method] of run.agentRequests) {
    const count = answered.get(String(id)) ?? 0;
    if (count > 1) {
      found.push({ invariant: "an agent request is answered at most once", subject: method });
    } else if (isEnd && count === 0) {
      found.push({ invariant: "an agent request is answered by the end", subject: method });
    }
  }
  return found;
}

function frameViolations(run: ModelRun): readonly Violation[] {
  const { emitted } = run.world.harness;
  const found: Violation[] = [];
  for (const line of emitted) {
    const key = cliFrameKeyOf(line) ?? "?";
    const subtype = stringField(recordField(line, "request"), "subtype") ?? "?";
    if (!CLI_FRAMES.has(key) || (key === "control_request" && !CLI_CONTROLS.has(subtype))) {
      found.push({ invariant: "every frame Desktop is sent is in the contract", subject: frameKeyOf(line) });
    }
  }
  const requests = linesOfType(emitted, "control_request");
  for (const [id, count] of countBy(requests.map((line) => stringField(line, "request_id") ?? ""))) {
    if (count > 1) {
      found.push({ invariant: "every control request sent to Desktop has an id of its own", subject: id });
    }
  }
  return found;
}

function settleViolations(run: ModelRun, isEnd: boolean): readonly Violation[] {
  const { end, harness } = run.world;
  const found: Violation[] = [];
  if (isEnd && (!end.isSettled || end.failure !== undefined)) {
    const subject = end.failure ?? "never settled";
    found.push({ invariant: "the session settles after its input closes, without rejecting", subject });
  }
  for (const line of harness.emitted.slice(end.linesAtSettle ?? harness.emitted.length)) {
    found.push({ invariant: "nothing is written after the session settles", subject: frameKeyOf(line) });
  }
  return found;
}

/** Every invariant broken so far: the ones that hold at every moment, and at the end the rest too. */
function violationsOf(run: ModelRun, options: { readonly isEnd: boolean }): readonly Violation[] {
  return [
    ...desktopReplyViolations(run, options.isEnd),
    ...agentReplyViolations(run, options.isEnd),
    ...frameViolations(run),
    ...settleViolations(run, options.isEnd),
  ];
}

export type { Invariant, Violation };
export { violationsOf };
