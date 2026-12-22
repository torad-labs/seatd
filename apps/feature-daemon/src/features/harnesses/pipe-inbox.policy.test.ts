import { expect, test } from "bun:test";
import { runningToolUses } from "#kernel/record-rules.ts";
import { builtInProfileOf, parseConfiguredProfiles } from "./configured-profile.policy.ts";
import { pipeInboxLine, readPipeInbox } from "./pipe-inbox.policy.ts";
import type { PipeInbox, PipeRecordFact } from "./pipe-inbox.types.ts";
import { isDequeueRecord, pipeRecordFact } from "./pipe-inbox-records.policy.ts";

/*
 * A pipe seat's inbox (34-seat-inbox.md section 14) as profile data: the lines it writes into the program's input,
 * and the records of the program's transcript it reads to tell what became of each message. The records below are
 * the shapes Claude Code 2.1.328 writes, read from real transcripts under ~/.claude/projects on November 21, 2026,
 * with their values replaced, and written as JSON as the transcript holds them.
 */

const UUID = "0b7c2d1e-4f5a-4b6c-8d9e-0f1a2b3c4d5e";
const REQUEST = "seatd-1f2e3d4c";
const WORDS = 'two\nlines and a "quote"';
const WORDS_JSON = JSON.stringify(WORDS);
const SETTLE_MS = 2000;
const OTHER_SETTLE_MS = 1500;
const QUEUED_AFTER_MS = 500;
const TOOL_USE = "toolu-running-bash";

const ANOTHER_RECORDS: Readonly<Record<string, readonly unknown[]>> = {
  started: [],
  absorbed: [],
  dropped: [],
  queued: [],
};
const ANOTHER_INBOX: Readonly<Record<string, unknown>> = {
  message: { text: "{text}", id: "{uuid}" },
  sendNow: { text: "{text}", id: "{uuid}", now: true },
  cancel: { cancel: "{uuid}", request: "{request}" },
  cancelSettleMs: OTHER_SETTLE_MS,
  queuedAfterMs: QUEUED_AFTER_MS,
  records: ANOTHER_RECORDS,
};

function claudeInbox(): PipeInbox {
  const inbox = builtInProfileOf("claude").pipeInbox;
  if (inbox === undefined) {
    throw new Error("Claude's profile names no pipeInbox");
  }
  return inbox;
}

test("Claude's message is Desktop's message line with the uuid seatd gives it, on one line", () => {
  const line = pipeInboxLine(claudeInbox().message, { text: WORDS, uuid: UUID });
  expect(line).toBe(
    `{"type":"user","message":{"role":"user","content":${WORDS_JSON}},"parent_tool_use_id":null,"priority":"next","uuid":"${UUID}"}`,
  );
});

test("Claude's send now is the same line at priority now, as Desktop re-sends a message it sends now", () => {
  const line = pipeInboxLine(claudeInbox().sendNow, { text: WORDS, uuid: UUID });
  expect(line).toBe(
    `{"type":"user","message":{"role":"user","content":${WORDS_JSON}},"parent_tool_use_id":null,"priority":"now","uuid":"${UUID}"}`,
  );
});

test("Claude's cancel is Desktop's cancel_async_message for the message's uuid, under seatd's request id", () => {
  expect(pipeInboxLine(claudeInbox().cancel, { uuid: UUID, request: REQUEST })).toBe(
    `{"type":"control_request","request_id":"${REQUEST}","request":{"subtype":"cancel_async_message","message_uuid":"${UUID}"}}`,
  );
});

test("Claude's stop is Desktop's interrupt request, with no cancel_queued", () => {
  const { interrupt } = claudeInbox();
  if (interrupt === undefined) {
    throw new Error("Claude's pipeInbox names no interrupt");
  }
  expect(pipeInboxLine(interrupt, { request: REQUEST })).toBe(
    `{"type":"control_request","request_id":"${REQUEST}","request":{"subtype":"interrupt"}}`,
  );
});

test("Claude's detach is Desktop's background_tasks request for a running tool use, under seatd's request id", () => {
  const { detach } = claudeInbox();
  if (detach === undefined) {
    throw new Error("Claude's pipeInbox names no detach");
  }
  expect(pipeInboxLine(detach, { toolUse: TOOL_USE, request: REQUEST })).toBe(
    `{"type":"control_request","request_id":"${REQUEST}","request":{"subtype":"background_tasks","tool_use_id":"${TOOL_USE}"}}`,
  );
});

test("Claude's cancel is judged after the time the profile gives, and a queued message held after the time it gives", () => {
  expect(claudeInbox().cancelSettleMs).toBe(SETTLE_MS);
  expect(claudeInbox().queuedAfterMs).toBe(QUEUED_AFTER_MS);
});

const RECORD_ROWS: readonly (readonly [string, string, PipeRecordFact | undefined])[] = [
  [
    "the user record of a turn of its own starts it",
    `{"type":"user","uuid":"${UUID}","message":{"role":"user","content":${WORDS_JSON}},"promptSource":"sdk"}`,
    { kind: "started", uuid: UUID },
  ],
  [
    "a queued_command attachment takes it into the running turn",
    `{"type":"attachment","uuid":"x","attachment":{"type":"queued_command","prompt":${WORDS_JSON},"source_uuid":"${UUID}","commandMode":"prompt"}}`,
    { kind: "absorbed", uuid: UUID },
  ],
  [
    "an enqueue says the words wait in the session's queue",
    `{"type":"queue-operation","operation":"enqueue","content":${WORDS_JSON},"sessionId":"x"}`,
    { kind: "queued", text: WORDS },
  ],
  [
    "a remove cleared on cancel drops it unrun",
    `{"type":"queue-operation","operation":"remove","reason":"cleared_on_cancel","commandUuid":"${UUID}","content":${WORDS_JSON}}`,
    { kind: "dropped", uuid: UUID, isWithdrawal: true },
  ],
  [
    "a remove absorbed mid-turn, as Claude Code 2.1.330 writes it, takes it into the running turn",
    `{"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","commandUuid":"${UUID}","content":${WORDS_JSON}}`,
    { kind: "absorbed", uuid: UUID },
  ],
  [
    "another attachment says nothing",
    `{"type":"attachment","uuid":"${UUID}","attachment":{"type":"output_style","style":"x"}}`,
    undefined,
  ],
  ["a bare dequeue says nothing", `{"type":"queue-operation","operation":"dequeue"}`, undefined],
];

test.each(RECORD_ROWS)("in Claude's records, %s", (_what, record, fact) => {
  expect(pipeRecordFact(JSON.parse(record), claudeInbox().records)).toEqual(fact);
});

test.each([
  [
    "a bare dequeue, as a cancel that took a message back writes it",
    `{"type":"queue-operation","operation":"dequeue","timestamp":"t","sessionId":"x"}`,
    true,
  ],
  ["an enqueue", `{"type":"queue-operation","operation":"enqueue","content":${WORDS_JSON}}`, false],
  ["a user record", `{"type":"user","uuid":"${UUID}","message":{"role":"user","content":"x"}}`, false],
])("in Claude's records, %s is a dequeue: %s", (_what, record, isDequeue) => {
  expect(isDequeueRecord(JSON.parse(record), claudeInbox().records)).toBe(isDequeue);
});

/** An assistant record with one tool_use block, as Claude Code 2.1.328 writes one, and the user record of its result. */
function toolUseRecord(id: string, name: string): unknown {
  return JSON.parse(
    `{"type":"assistant","uuid":"a-${id}","message":{"role":"assistant","content":[{"type":"tool_use","id":"${id}","name":"${name}","input":{},"caller":{"type":"direct"}}]}}`,
  );
}

function toolResultRecord(id: string): unknown {
  return JSON.parse(
    `{"type":"user","uuid":"r-${id}","message":{"role":"user","content":[{"tool_use_id":"${id}","type":"tool_result","content":[{"type":"text","text":"ok"}]}]}}`,
  );
}

test("Claude's running tools are the Bash, PowerShell, Agent and Task uses with no result yet, as Desktop detaches", () => {
  const records = [
    toolUseRecord("t-bash", "Bash"),
    toolUseRecord("t-done", "Bash"),
    toolUseRecord("t-read", "Read"),
    toolResultRecord("t-done"),
    toolUseRecord("t-ps", "PowerShell"),
    toolUseRecord("t-agent", "Agent"),
    toolUseRecord("t-task", "Task"),
    // An API request blob carries the same content and is no tool use of the turn.
    JSON.parse(
      `{"type":"api-request-blob","message":{"role":"assistant","content":[{"type":"tool_use","id":"t-blob","name":"Bash"}]}}`,
    ),
  ];

  expect(runningToolUses(records, claudeInbox().records)).toEqual(["t-bash", "t-ps", "t-agent", "t-task"]);
});

test("a profile with no detach line and no dequeue or tool records reads, with none of them", () => {
  const read = readPipeInbox(ANOTHER_INBOX);
  if (!read.ok) {
    throw new Error(read.error);
  }
  expect(read.value.detach).toBeUndefined();
  expect(read.value.records.dequeued).toEqual([]);
  expect(read.value.records.toolStarted).toEqual([]);
  expect(runningToolUses([toolUseRecord("t-bash", "Bash")], read.value.records)).toEqual([]);
});

test("a program of another provider needs only its profile for an inbox", () => {
  const parsed = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", pipeInbox: ANOTHER_INBOX }]),
  );
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  expect(parsed.value[0]?.pipeInbox?.cancelSettleMs).toBe(OTHER_SETTLE_MS);
  expect(parsed.value[0]?.pipeInbox?.interrupt).toBeUndefined();
});

test.each([
  ["a message with no place for the words", { ...ANOTHER_INBOX, message: { id: "{uuid}" } }],
  ["a message with no place for the uuid", { ...ANOTHER_INBOX, message: { text: "{text}" } }],
  ["a cancel with no request id", { ...ANOTHER_INBOX, cancel: { cancel: "{uuid}" } }],
  ["a settle time that is no whole number of milliseconds", { ...ANOTHER_INBOX, cancelSettleMs: 1.5 }],
  ["a queued time that is no whole number of milliseconds", { ...ANOTHER_INBOX, queuedAfterMs: -1 }],
  [
    "a rule with no field",
    { ...ANOTHER_INBOX, records: { ...ANOTHER_RECORDS, started: [{ match: { type: "user" } }] } },
  ],
  ["records with a kind missing", { ...ANOTHER_INBOX, records: { started: [], absorbed: [], dropped: [] } }],
  ["a detach with no place for the tool use", { ...ANOTHER_INBOX, detach: { stop: "{request}" } }],
  ["a program's mark that takes the words", { ...ANOTHER_INBOX, program: { said: "{text}" } }],
  ["a program's mark that is no object", { ...ANOTHER_INBOX, program: true }],
  ["a detach with no request id", { ...ANOTHER_INBOX, detach: { stop: "{toolUse}" } }],
  [
    "a rule that reads each item with nothing for the items to match",
    {
      ...ANOTHER_INBOX,
      records: { ...ANOTHER_RECORDS, toolStarted: [{ match: { type: "a" }, each: "content", field: "id" }] },
    },
  ],
  [
    "a dequeue rule whose match is not all strings",
    { ...ANOTHER_INBOX, records: { ...ANOTHER_RECORDS, dequeued: [{ match: { type: 1 } }] } },
  ],
])("a pipeInbox with %s is refused", (_what, raw) => {
  expect(readPipeInbox(raw).ok).toBe(false);
});
