import { expect, test } from "bun:test";
import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { outstandingAfter } from "./_acp-model-questions.ts";
import { cardIdOf, type Trace, type TraceEvent } from "./_acp-model-trace.ts";
import { result } from "./_acp-model-trace-lines.ts";
import { violationsOf } from "./_acp-session-model-checks.ts";
import { runModel } from "./_acp-session-model-exceptions.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What `agy` still waits on when it asks under an id another of its requests holds (`_acp-model-questions.ts`): the
 * transition table of the requests outstanding, one row per way an answer under a shared id can be read; the join
 * check, which a question holds and a file read does not; the model's `agy`, which refuses a prompt at the door
 * while its question is unanswered and takes one once it is, whatever was answered under the same id; and the order
 * the translator reads `agy`'s requests in.
 */

const READ = "fs/read_text_file";
const PERMISSION = "session/request_permission";
const ELICITATION = "elicitation/create";
const ID = 1002;

function ask(method: string, launch = 0): TraceEvent {
  return { kind: "ask", launch, id: ID, method };
}

/** The translator's answer under `ID`: typed as `answers`'s response, or a refusal. */
function reply(answers: string | undefined, id = ID): TraceEvent {
  return { kind: "reply", launch: 0, id, answers };
}

const ROWS: readonly (readonly [name: string, trace: Trace, outstanding: readonly string[]])[] = [
  [
    "a permission's answer ends the permission, not the read asked before it",
    [ask(READ), ask(PERMISSION), reply(PERMISSION)],
    [READ],
  ],
  [
    "a refusal ends the read, not the permission asked before it",
    [ask(PERMISSION), ask(READ), reply(undefined)],
    [PERMISSION],
  ],
  [
    "of two permissions under one id, one answer ends one",
    [ask(PERMISSION), ask(PERMISSION), reply(PERMISSION)],
    [PERMISSION],
  ],
  [
    "a permission's answer ends the permission, not the elicitation asked before it",
    [ask(ELICITATION), ask(PERMISSION), reply(PERMISSION)],
    [ELICITATION],
  ],
  [
    "a typed answer with no request of its type ends a question before a read",
    [ask(READ), ask(ELICITATION), reply(PERMISSION)],
    [READ],
  ],
  [
    "a refusal of the only request under the id ends it, a question too",
    [ask(PERMISSION), reply(undefined)],
    [],
  ],
  ["an answer under another id ends nothing", [ask(PERMISSION), reply(PERMISSION, ID + 1)], [PERMISSION]],
  ["an answer on another launch ends nothing", [ask(PERMISSION, 1), reply(PERMISSION)], [PERMISSION]],
];

test.each(ROWS.map(([name, trace, outstanding]) => [name, trace, outstanding] as const))(
  "%s",
  (_name, trace, outstanding) => {
    expect(outstandingAfter(trace).map((request) => request.method)).toEqual([...outstanding]);
  },
);

const JOIN = "a person's message that can join the running turn is given to agy before that turn ends";

/** A message typed while `asked` is outstanding under the id of a refused read, given only after the turn's result. */
function heldWhile(asked: string, answer: string | undefined): Trace {
  return [
    { kind: "user", uuid: "user-1" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    ask(asked),
    ask(READ),
    reply(undefined),
    { kind: "user", uuid: "user-2" },
    reply(answer),
    { kind: "prompt_end", prompt: 1, ending: "done" },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 2, ending: "done" },
    result("user-2"),
    { kind: "settled", failure: undefined },
  ];
}

test("a question outstanding under a refused read's id holds a message out of the turn; a second read does not", () => {
  const broken = [heldWhile(PERMISSION, PERMISSION), heldWhile(READ, undefined)].map((trace) =>
    violationsOf(trace, { isEnd: true }).map((violation) => violation.invariant),
  );
  expect(broken).toEqual([[], [JOIN]]);
});

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const FLAGS = { model: NEON_NAME, effort: "low" } as const;

/** How the first prompt carrying a person's message ended. */
async function firstEndingOf(ops: readonly ModelOp[]): Promise<string | undefined> {
  const { trace } = await runModel(ops, FLAGS);
  const given = trace.find((event) => event.kind === "prompt" && event.message !== undefined);
  if (given?.kind !== "prompt") {
    return undefined;
  }
  const ended = trace.find((event) => event.kind === "prompt_end" && event.prompt === given.prompt);
  if (ended?.kind !== "prompt_end") {
    return undefined;
  }
  return ended.ending;
}

test("a request written after an unread question reaches the translator after it", async () => {
  const { trace, violations } = await runModel(
    [
      { kind: "user" },
      { kind: "ask", method: PERMISSION, isIdReused: false, isUnread: true },
      { kind: "ask", method: READ, isIdReused: false, isUnread: false },
      { kind: "deliver" },
    ],
    FLAGS,
  );
  let permissionId: number | undefined;
  let readId: number | undefined;
  for (const event of trace) {
    if (event.kind === "ask" && event.method === PERMISSION) {
      permissionId = event.id;
    } else if (event.kind === "ask" && event.method === READ) {
      readId = event.id;
    }
  }
  const cardAt = trace.findIndex((event) => {
    if (event.kind !== "frame" || cardIdOf(event.line) === undefined) {
      return false;
    }
    const request = recordField(event.line, "request");
    return stringField(request, "tool_use_id") === `ask-${String(permissionId)}`;
  });
  const refusedAt = trace.findIndex(
    (event) => event.kind === "reply" && event.answers === undefined && event.id === readId,
  );
  expect(cardAt).toBeGreaterThanOrEqual(0);
  expect(refusedAt).toBeGreaterThan(cardAt);
  expect(violations).toEqual([]);
});

test("agy refuses a prompt at the door while its question waits", async () => {
  const ending = await firstEndingOf([
    { kind: "initialize" },
    { kind: "ask", method: PERMISSION, isIdReused: false, isUnread: true },
    { kind: "ask", method: READ, isIdReused: true, isUnread: false },
    { kind: "user" },
    { kind: "deliver" },
  ]);
  expect(ending).toBe("refused");
});

test("agy takes a prompt once its question is answered, though a read under the same id is not answered yet", async () => {
  const ending = await firstEndingOf([
    { kind: "initialize" },
    { kind: "ask", method: PERMISSION, isIdReused: false, isUnread: false },
    { kind: "ask", method: READ, isIdReused: true, isUnread: true },
    { kind: "answer", pick: 0, isAllowed: true },
    { kind: "user" },
    { kind: "finish", end: "end_turn" },
  ]);
  expect(ending).toBe("done");
});
