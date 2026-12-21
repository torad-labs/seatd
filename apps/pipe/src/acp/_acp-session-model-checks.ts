import contract from "../../../../fixtures/desktop-cli-protocol/protocol-contract.json" with { type: "json" };
import { cliFrameKeyOf } from "../pipe/pipe-protocol-corpus.policy.ts";
import { answeredIdOf, frameKeyOf, framesOf, type Trace } from "./_acp-model-trace.ts";
import { changeOrderViolations } from "./_acp-session-change-order-checks.ts";
import { configViolations } from "./_acp-session-config-checks.ts";
import { flowViolations } from "./_acp-session-flow-checks.ts";
import { giveBackViolations } from "./_acp-session-give-back-checks.ts";
import type { Violation } from "./_acp-session-invariants.ts";
import { joinViolations } from "./_acp-session-join-checks.ts";
import { readViolations } from "./_acp-session-read-checks.ts";
import { sendNowViolations } from "./_acp-session-send-now-checks.ts";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * The protocol invariants of the session model over a run's trace, checked after every operation (the ones that must
 * hold at every moment) and once more at the end (all of them), together with the data-flow ones. The translator
 * keeps no ledger of the ids it is sent: each request line it reads is answered on its own, so a request sent twice
 * under one id is owed two answers, and the ledger here counts lines, not ids.
 */

const CLI_FRAMES: ReadonlySet<string> = new Set(contract.cli_to_app_frames);
const CLI_CONTROLS: ReadonlySet<string> = new Set(contract.cli_to_app_control_requests);

function bump(counts: Map<string, number>, key: string): number {
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  return count;
}

function subtypeOf(request: JsonRecord): string {
  return stringField(request, "subtype") ?? "?";
}

interface Ledger {
  readonly sent: Map<string, number>;
  /** What each request is, for a violation's subject: a Desktop subtype or an agent method. */
  readonly names: Map<string, string>;
  readonly answered: Map<string, number>;
}

function newLedger(): Ledger {
  return { sent: new Map(), names: new Map(), answered: new Map() };
}

/** Counts one answer to `key`, and says whether it is one more than was sent under it. */
function isAnswerTooMany(ledger: Ledger, key: string): boolean {
  return bump(ledger.answered, key) > (ledger.sent.get(key) ?? 0);
}

/** The requests still owed an answer, of those sent less the ones owed none (`unowed`): what each is, and its key. */
function owed(
  ledger: Ledger,
  unowed: (key: string) => number,
): readonly { readonly subject: string; readonly about: string }[] {
  return [...ledger.sent]
    .filter(([key, count]) => (ledger.answered.get(key) ?? 0) < count - unowed(key))
    .map(([key]) => ({ subject: ledger.names.get(key) ?? "?", about: key }));
}

function desktopAnswerViolation(ledger: Ledger, id: string): readonly Violation[] {
  const subject = ledger.names.get(id);
  if (subject === undefined) {
    return [{ invariant: "no answer names a request Desktop never sent", subject: id, about: id }];
  }
  if (isAnswerTooMany(ledger, id)) {
    return [{ invariant: "a Desktop control request is answered at most once", subject, about: id }];
  }
  return [];
}

function desktopReplyViolations(trace: Trace, isEnd: boolean): readonly Violation[] {
  const ledger = newLedger();
  const found: Violation[] = [];
  for (const event of trace) {
    if (event.kind === "control") {
      bump(ledger.sent, event.id);
      ledger.names.set(event.id, subtypeOf(event.request));
    } else if (event.kind === "frame") {
      const id = answeredIdOf(event.line);
      if (id !== undefined) {
        found.push(...desktopAnswerViolation(ledger, id));
      }
    }
  }
  if (isEnd) {
    for (const request of owed(ledger, () => 0)) {
      found.push({ invariant: "a Desktop control request is answered by the end", ...request });
    }
  }
  return found;
}

function agentKeyOf(launch: number, id: JsonValue): string {
  return JSON.stringify([launch, id]);
}

/**
 * How many of the requests sent under a key are owed nothing: every one on a launch of `agy` that exited, as nothing
 * can reach it; else each the session first read after it closed that launch's connection, as no answer to it can
 * reach `agy`. Counted line by line, so an unread request owes nothing only for itself, not for another under its id.
 */
function unowedIn(trace: Trace): (key: string, launch: number | undefined) => number {
  const exited = new Set<number>();
  const unreadAtClose = new Map<string, number>();
  for (const event of trace) {
    if (event.kind === "exited") {
      exited.add(event.launch);
    } else if (event.kind === "closed") {
      for (const id of event.unread ?? []) {
        bump(unreadAtClose, agentKeyOf(event.launch, id));
      }
    }
  }
  return (key: string, launch: number | undefined): number => {
    if (exited.has(launch ?? -1)) {
      return Number.POSITIVE_INFINITY;
    }
    return unreadAtClose.get(key) ?? 0;
  };
}

function agentReplyViolations(trace: Trace, isEnd: boolean): readonly Violation[] {
  const ledger = newLedger();
  const launchOf = new Map<string, number>();
  const found: Violation[] = [];
  for (const event of trace) {
    if (event.kind === "ask") {
      const key = agentKeyOf(event.launch, event.id);
      bump(ledger.sent, key);
      ledger.names.set(key, event.method);
      launchOf.set(key, event.launch);
    } else if (event.kind === "reply") {
      const key = agentKeyOf(event.launch, event.id);
      if (ledger.names.has(key) && isAnswerTooMany(ledger, key)) {
        found.push({
          invariant: "an agent request is answered at most once",
          subject: ledger.names.get(key) ?? "?",
          about: key,
        });
      }
    }
  }
  if (isEnd) {
    const unowedOf = unowedIn(trace);
    for (const request of owed(ledger, (key: string): number => unowedOf(key, launchOf.get(key)))) {
      found.push({ invariant: "an agent request is answered by the end", ...request });
    }
  }
  return found;
}

function frameViolations(trace: Trace): readonly Violation[] {
  const found: Violation[] = [];
  const requestIds = new Set<string>();
  for (const line of framesOf(trace)) {
    const key = cliFrameKeyOf(line) ?? "?";
    const subtype = stringField(recordField(line, "request"), "subtype") ?? "?";
    if (!CLI_FRAMES.has(key) || (key === "control_request" && !CLI_CONTROLS.has(subtype))) {
      found.push({ invariant: "every frame Desktop is sent is in the contract", subject: frameKeyOf(line) });
    }
    const id = stringField(line, "request_id");
    if (key === "control_request" && id !== undefined) {
      if (requestIds.has(id)) {
        found.push({
          invariant: "every control request sent to Desktop has an id of its own",
          subject: id,
          about: id,
        });
      }
      requestIds.add(id);
    }
  }
  return found;
}

function settleViolations(trace: Trace, isEnd: boolean): readonly Violation[] {
  let at = trace.findIndex((event) => event.kind === "settled");
  if (at < 0) {
    at = trace.length;
  }
  const settled = trace[at];
  const found: Violation[] = [];
  if (isEnd && (settled?.kind !== "settled" || settled.failure !== undefined)) {
    let subject = "never settled";
    if (settled?.kind === "settled") {
      subject = settled.failure ?? subject;
    }
    found.push({ invariant: "the session settles after its input closes, without rejecting", subject });
  }
  for (const line of framesOf(trace.slice(at))) {
    found.push({ invariant: "nothing is written after the session settles", subject: frameKeyOf(line) });
  }
  return found;
}

/** Every invariant broken so far: the ones that hold at every moment, and at the end the rest too. */
function violationsOf(trace: Trace, options: { readonly isEnd: boolean }): readonly Violation[] {
  return [
    ...desktopReplyViolations(trace, options.isEnd),
    ...agentReplyViolations(trace, options.isEnd),
    ...frameViolations(trace),
    ...settleViolations(trace, options.isEnd),
    ...flowViolations(trace, options),
    ...readViolations(trace),
    ...giveBackViolations(trace),
    ...joinViolations(trace),
    ...changeOrderViolations(trace),
    ...sendNowViolations(trace),
    ...configViolations(trace),
  ];
}

export { violationsOf };
