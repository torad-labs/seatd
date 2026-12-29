import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { SessionFact } from "../../acp/acp-interaction-work.types.ts";

import { INPUT_FLAGS, inputBlocksOf } from "../../acp/acp-record-actions.policy.ts";
import { framed, recordOf } from "../pipe-lines.policy.ts";

/* The bridge's record as an adapter reads it back: a fact of the trace, or the answer to an action. */

/** The answer to an action, by the action's id. */
interface RecordAnswer {
  readonly action: string;
  readonly refusal: string | undefined;
  readonly result?: Fields;
  readonly code?: string;
}

type Check = (value: unknown) => boolean;

function isText(value: unknown): boolean {
  return typeof value === "string";
}
function isOpener(value: unknown): boolean {
  return value === null || isName(value);
}
function isMaybeTurn(value: unknown): boolean {
  return value === undefined || isName(value);
}
function isAsk(value: unknown): boolean {
  return value === "permission" || value === "question";
}

const PROMPT = { prompt: isName, native: isName, turn: isMaybeTurn } as const;

/** What each fact must hold to be read as one, by its kind and status. A status not named here has its kind's. */
const HOLDS: ReadonlyMap<string, Readonly<Record<string, Check>>> = new Map(
  Object.entries({
    generation: {},
    input: { input: isName, turn: isMaybeTurn },
    "turn opened": { turn: isName, opener: isOpener },
    "turn ended": {
      turn: isName,
      opener: isOpener,
      outcome: isName,
    },
    "prompt opened": { ...PROMPT, ask: isAsk, call: isName, tool: isName, input: isObject },
    "prompt settled": { ...PROMPT, outcome: isName },
    said: { turn: isName, text: isText },
    "tool started": { call: isName, tool: isName, turn: isName, input: isObject },
    "tool ended": { call: isName, outcome: isName },
    "toolReport shown": {
      call: isName,
      text: isText,
      isError: (value: unknown) => typeof value === "boolean",
    },
    "task started": { task: isName, work: isName, turn: isMaybeTurn },
    "task ended": { task: isName, outcome: isName },
    settings: { settings: isObject },
    compaction: {},
    used: {
      turn: isName,
      model: isText,
      window: Number.isFinite,
      tokens: isObject,
      durationMs: Number.isFinite,
    },
  }),
);

/** Whether a line of the record is a fact this build knows, with all that it reads of one. */
function isSessionFact(line: Fields): line is Fields & SessionFact {
  const { kind, status } = line;
  const holds = HOLDS.get(`${String(kind)} ${String(status)}`) ?? HOLDS.get(String(kind));
  return (
    holds !== undefined && isName(status) && Object.entries(holds).every(([key, check]) => check(line[key]))
  );
}

function answerIn(line: Fields): RecordAnswer | undefined {
  const { kind, action, status, detail } = line;
  if (kind !== "answer" || !isName(action)) {
    return undefined;
  }
  let refusal: string | undefined;
  if (status !== "done") {
    refusal = "the session refused it";
    if (isName(detail)) {
      refusal = detail;
    }
  }
  return {
    action,
    refusal,
    ...(isObject(line.result) && { result: line.result }),
    ...(isName(line.code) && { code: line.code }),
  };
}

/** Request and response conversion has no session, clock, queue or retry policy. */
function actionLineOf(action: string, name: string, payload: Fields): string {
  if (name !== "input") {
    return framed({ action, name, payload });
  }
  const input = {
    text: payload.text,
    ...(Array.isArray(payload.blocks) && { blocks: inputBlocksOf(payload.blocks) }),
    ...Object.fromEntries(INPUT_FLAGS.map((flag) => [flag, payload[flag]])),
  };
  return framed({ action, name, payload: input });
}

type BridgeRecord =
  | { readonly kind: "answer"; readonly value: RecordAnswer }
  | { readonly kind: "fact"; readonly value: SessionFact }
  | { readonly kind: "other"; readonly value: Fields };

function bridgeRecordOf(line: string): BridgeRecord | undefined {
  const record = recordOf(line);
  if (record === undefined) {
    if (line.trim().length > 0) {
      throw new Error("the bridge wrote a line that is no record");
    }
    return undefined;
  }
  const answer = answerIn(record);
  if (answer !== undefined) {
    return { kind: "answer", value: answer };
  }
  if (isSessionFact(record)) {
    return { kind: "fact", value: record };
  }
  return { kind: "other", value: record };
}

export type { RecordAnswer };
export { actionLineOf, answerIn, bridgeRecordOf, isSessionFact };
