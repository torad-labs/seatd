import type { PipeInbox } from "#features/harnesses/pipe-inbox.types.ts";
import {
  isDequeueRecord,
  isUnnamedQueueRecord,
  pipeRecordFact,
} from "#features/harnesses/pipe-inbox-records.policy.ts";
import type { PipeRead, PipeWatch } from "#features/messaging/pipe-session.port.ts";

/** A transcript line as a record; a line that is no JSON, as the cut first line of a tail, is none. */
function recordOf(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/** A record's content blocks, or its one string as one text block. */
function blocksOf(content: unknown): readonly unknown[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (Array.isArray(content)) {
    return content;
  }
  return [];
}

/**
 * The words a person's turn holds, as a record a turn of its own begins on writes them: its message's text, whole.
 * Undefined for the harness's own records (`isMeta`), a tool's result returned as a user record, or one with no text.
 */
function userTextOf(record: unknown): string | undefined {
  if (typeof record !== "object" || record === null || !("message" in record)) {
    return undefined;
  }
  if ("isMeta" in record && record.isMeta === true) {
    return undefined;
  }
  const { message } = record;
  if (typeof message !== "object" || message === null || !("content" in message)) {
    return undefined;
  }
  const blocks = blocksOf(message.content);
  const isText = (block: unknown): block is { readonly text: string } =>
    typeof block === "object" &&
    block !== null &&
    "type" in block &&
    block.type === "text" &&
    "text" in block &&
    typeof block.text === "string";
  if (blocks.length === 0 || !blocks.every(isText)) {
    return undefined;
  }
  return blocks.map((block) => block.text).join("");
}

/** Native Claude can start a turn under its own UUID; a correlated bridge cannot prove intake by matching words. */
function provedByText(
  record: unknown,
  options: { readonly watch: PipeWatch; readonly started: ReadonlySet<string> },
): string | undefined {
  const { watch, started } = options;
  const text = userTextOf(record);
  if (text === undefined || watch.uuids.length !== watch.texts.length) {
    return undefined;
  }
  return watch.uuids.find(
    (uuid, index) =>
      !started.has(uuid) && watch.texts[index] === text && watch.uuidOnly?.includes(uuid) !== true,
  );
}

type Found = Record<
  "started" | "absorbed" | "dropped" | "queued" | "queuedUuids" | "withdrawn" | "uncertain",
  Set<string>
>;

function noteRecord(
  found: Found,
  record: unknown,
  options: { readonly inbox: PipeInbox; readonly watch: PipeWatch },
): void {
  const { inbox, watch } = options;
  const fact = pipeRecordFact(record, inbox.records);
  if (fact?.kind === "queued") {
    if (watch.texts.includes(fact.text)) {
      found.queued.add(fact.text);
    }
    if (fact.uuid !== undefined && watch.uuidOnly?.includes(fact.uuid) === true) {
      found.queuedUuids.add(fact.uuid);
    }
  } else if (fact !== undefined && watch.uuids.includes(fact.uuid)) {
    found[fact.kind].add(fact.uuid);
    if (fact.isWithdrawal === true) {
      found.withdrawn.add(fact.uuid);
    }
  } else if (fact?.kind === "started") {
    const proved = provedByText(record, { watch, started: found.started });
    if (proved !== undefined) {
      found.started.add(proved);
    }
  }
}

function factsOf(
  lines: readonly string[],
  options: { readonly inbox: PipeInbox; readonly watch: PipeWatch },
): Omit<PipeRead, "mark"> {
  const found: Found = {
    started: new Set<string>(),
    absorbed: new Set<string>(),
    dropped: new Set<string>(),
    withdrawn: new Set<string>(),
    uncertain: new Set<string>(),
    queued: new Set<string>(),
    queuedUuids: new Set<string>(),
  };
  let dequeued = 0;
  let queuedUnnamed = 0;
  for (const line of lines) {
    const record = recordOf(line);
    if (isDequeueRecord(record, options.inbox.records)) {
      dequeued += 1;
    }
    if (isUnnamedQueueRecord(record, options.inbox.records)) {
      queuedUnnamed += 1;
    }
    noteRecord(found, record, options);
  }
  return { ...found, queuedUnnamed, dequeued };
}

export { factsOf, recordOf };
