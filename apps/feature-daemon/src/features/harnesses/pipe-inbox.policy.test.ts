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

test("Send now changes only the priority of the escaped one-line message", () => {
  const inbox = claudeInbox();
  const values = { text: WORDS, uuid: UUID };
  const line = pipeInboxLine(inbox.message, values);
  expect(line).toBe(
    `{"type":"user","message":{"role":"user","content":${WORDS_JSON}},"parent_tool_use_id":null,"priority":"next","uuid":"${UUID}"}`,
  );
  expect(inbox.queuedAfterMs).toBe(QUEUED_AFTER_MS);
  expect(pipeRecordFact(JSON.parse(line), inbox.records)).toEqual({ kind: "started", uuid: UUID });
  expect(pipeInboxLine(inbox.sendNow, values)).toBe(line.replace('"priority":"next"', '"priority":"now"'));
});

test("a cancel targets a message UUID while a stop interrupts only the current turn", () => {
  const inbox = claudeInbox();
  expect(inbox.cancelSettleMs).toBe(SETTLE_MS);
  expect(pipeInboxLine(inbox.cancel, { uuid: UUID, request: REQUEST })).toBe(
    `{"type":"control_request","request_id":"${REQUEST}","request":{"subtype":"cancel_async_message","message_uuid":"${UUID}"}}`,
  );
  const { interrupt } = inbox;
  if (interrupt === undefined) {
    throw new Error("Claude's pipeInbox names no interrupt");
  }
  expect(pipeInboxLine(interrupt, { request: REQUEST })).toBe(
    `{"type":"control_request","request_id":"${REQUEST}","request":{"subtype":"interrupt"}}`,
  );
});

test("queue progress, absorption and withdrawal remain distinct even for the same message", () => {
  const { records } = claudeInbox();
  const operation = { type: "queue-operation", operation: "remove", commandUuid: UUID, content: WORDS };
  const attachment: unknown = JSON.parse(
    `{"type":"attachment","uuid":"x","attachment":{"type":"queued_command","prompt":${WORDS_JSON},"source_uuid":"${UUID}","commandMode":"prompt"}}`,
  );
  const transcript = [
    { type: "queue-operation", operation: "enqueue", content: WORDS, sessionId: "x" },
    { type: "attachment", uuid: UUID, attachment: { type: "output_style", style: "x" } },
    { type: "queue-operation", operation: "dequeue" },
    attachment,
    { ...operation, reason: "absorbed_mid_turn" },
    { ...operation, reason: "cleared_on_cancel" },
  ];
  const absorbed: PipeRecordFact = { kind: "absorbed", uuid: UUID };
  expect(transcript.map((row) => pipeRecordFact(row, records))).toEqual([
    { kind: "queued", text: WORDS },
    undefined,
    undefined,
    absorbed,
    absorbed,
    { kind: "dropped", uuid: UUID, isWithdrawal: true },
  ]);
  expect(transcript.filter((row) => isDequeueRecord(row, records))).toEqual([
    { type: "queue-operation", operation: "dequeue" },
  ]);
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

  const inbox = claudeInbox();
  const running = runningToolUses(records, inbox.records);
  expect(running).toEqual(["t-bash", "t-ps", "t-agent", "t-task"]);
  if (inbox.detach === undefined) {
    throw new Error("Claude's pipeInbox names no detach");
  }
  expect(pipeInboxLine(inbox.detach, { toolUse: running[0], request: REQUEST })).toBe(
    `{"type":"control_request","request_id":"${REQUEST}","request":{"subtype":"background_tasks","tool_use_id":"t-bash"}}`,
  );
});

test("a program of another provider needs only its profile for an inbox", () => {
  const parsed = parseConfiguredProfiles(
    JSON.stringify([{ provider: "quill", executable: "quill", pipeInbox: ANOTHER_INBOX }]),
  );
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const inbox = parsed.value[0]?.pipeInbox;
  if (inbox === undefined) {
    throw new Error("the configured inbox is missing");
  }
  const line = pipeInboxLine(inbox.message, { text: WORDS, uuid: UUID });
  expect(line).toBe(`{"text":${WORDS_JSON},"id":"${UUID}"}`);
  expect(inbox.cancelSettleMs).toBe(OTHER_SETTLE_MS);
  expect(inbox.interrupt).toBeUndefined();
  expect(runningToolUses([toolUseRecord("t-bash", "Bash")], inbox.records)).toEqual([]);
});

test("each inbox line requires each of its own slots exactly once, even when nested", () => {
  const required = {
    message: ["{text}", "{uuid}"],
    sendNow: ["{text}", "{uuid}"],
    cancel: ["{uuid}", "{request}"],
    detach: ["{toolUse}", "{request}"],
    interrupt: ["{request}"],
  };
  for (const [name, slots] of Object.entries(required)) {
    const template = (values: string[]): unknown => ({ ...ANOTHER_INBOX, [name]: { payload: values } });
    expect(readPipeInbox(template(slots)).ok).toBe(true);
    for (const slot of slots) {
      const diagnostic = expect.stringContaining(`pipeInbox.${name} must hold ${slot}`);
      expect(readPipeInbox(template(slots.filter((value) => value !== slot)))).toMatchObject({
        ok: false,
        error: diagnostic,
      });
      expect(readPipeInbox(template([...slots, slot]))).toMatchObject({ ok: false, error: diagnostic });
    }
  }
});

test("a program mark must be an object and cannot take the message text", () => {
  for (const program of [{ said: "{text}" }, true]) {
    expect(readPipeInbox({ ...ANOTHER_INBOX, program })).toMatchObject({
      ok: false,
      error: expect.stringContaining("pipeInbox.program"),
    });
  }
});

test("both inbox durations must be positive safe integers, with the offending field named", () => {
  const fraction = 1.5;
  for (const key of ["cancelSettleMs", "queuedAfterMs"]) {
    for (const value of [-1, 0, fraction, Number.MAX_SAFE_INTEGER + 1, "1"]) {
      expect(readPipeInbox({ ...ANOTHER_INBOX, [key]: value })).toEqual({
        ok: false,
        error: `pipeInbox.${key} must be a whole number of milliseconds above 0`,
      });
    }
    expect(readPipeInbox({ ...ANOTHER_INBOX, [key]: 1 }).ok).toBe(true);
  }
});

test("every required record kind needs a list and each rule must name the field it extracts", () => {
  for (const key of Object.keys(ANOTHER_RECORDS)) {
    const missing = { ...ANOTHER_RECORDS, [key]: undefined };
    const incomplete = { ...ANOTHER_RECORDS, [key]: [{ match: { type: "user" } }] };
    expect(readPipeInbox({ ...ANOTHER_INBOX, records: missing })).toEqual({
      ok: false,
      error: `pipeInbox.records.${key} must be a list of rules`,
    });
    expect(readPipeInbox({ ...ANOTHER_INBOX, records: incomplete })).toEqual({
      ok: false,
      error: `pipeInbox.records.${key}[0].field must name a field`,
    });
  }
});

test("optional record selectors need string matches and a filter for each list traversal", () => {
  const toolStarted = [{ match: { type: "a" }, each: "content", field: "id" }];
  const dequeued = [{ match: { type: 1 } }];
  expect(readPipeInbox({ ...ANOTHER_INBOX, records: { ...ANOTHER_RECORDS, toolStarted } })).toMatchObject({
    ok: false,
    error: expect.stringContaining("pipeInbox.records.toolStarted[0]"),
  });
  expect(readPipeInbox({ ...ANOTHER_INBOX, records: { ...ANOTHER_RECORDS, dequeued } })).toMatchObject({
    ok: false,
    error: expect.stringContaining("pipeInbox.records.dequeued[0]"),
  });
});
