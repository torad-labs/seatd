import { arrayField, isJsonRecord, numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";
import { ALL_QUESTION_IDS } from "./check-questions.policy.ts";
import type {
  AgentMark,
  BuildMark,
  CheckOutcome,
  CheckRecord,
  CheckTrigger,
  ConversationMark,
  FileMark,
} from "./check-record.types.ts";
import type { QuestionId, Verdict } from "./check-result.types.ts";

/*
 * A check record written as one JSON line and read back. A line that cannot be read is skipped, never guessed at:
 * a status built from it would claim a check nobody can show.
 */

const OUTCOMES: readonly CheckOutcome[] = ["passed", "failed", "unanswered", "notRun"];
const TRIGGERS: readonly CheckTrigger[] = ["command", "install", "agentChange"];
const VERDICTS: readonly Verdict[] = ["passed", "failed", "unanswered", "notApplicable"];

function fileJson(file: FileMark | undefined): JsonValue {
  if (file === undefined) {
    return null;
  }
  return { ...file };
}

function conversationJson(conversation: ConversationMark | undefined): JsonValue {
  if (conversation === undefined) {
    return null;
  }
  return {
    id: conversation.id ?? null,
    isRemoved: conversation.isRemoved,
    reason: conversation.reason ?? null,
  };
}

function conversationOf(raw: JsonRecord | undefined): ConversationMark | undefined {
  const id = stringField(raw, "id");
  const isRemoved = raw?.isRemoved;
  if (typeof isRemoved !== "boolean") {
    return undefined;
  }
  // A conversation never named was never deleted: a mark that says otherwise is not read.
  if (id === undefined && isRemoved === true) {
    return undefined;
  }
  return { id, isRemoved, reason: stringField(raw, "reason") };
}

function onlyJson(only: readonly QuestionId[] | undefined): JsonValue {
  if (only === undefined) {
    return null;
  }
  return [...only];
}

/**
 * The questions a run was asked for by name: a list, whatever it holds, marks the run partial, so a name this build
 * no longer knows is left out and the run stays partial.
 */
function onlyOf(raw: JsonRecord): readonly QuestionId[] | undefined {
  if (!Array.isArray(raw.only)) {
    return undefined;
  }
  return ALL_QUESTION_IDS.filter((id) => arrayField(raw, "only").includes(id));
}

function recordLineOf(record: CheckRecord): string {
  const line: JsonRecord = {
    harness: record.harness,
    agent: {
      name: record.agent.name,
      version: record.agent.version ?? null,
      file: fileJson(record.agent.file),
    },
    build: {
      version: record.build.version,
      commit: record.build.commit ?? null,
      file: fileJson(record.build.file),
    },
    checkedAt: record.checkedAt,
    trigger: record.trigger,
    outcome: record.outcome,
    reason: record.reason ?? null,
    questions: record.questions.map((question) => ({ id: question.id, verdict: question.verdict })),
    only: onlyJson(record.only),
    conversation: conversationJson(record.conversation),
  };
  return `${JSON.stringify(line)}\n`;
}

function fileOf(raw: JsonRecord | undefined): FileMark | undefined {
  const path = stringField(raw, "path");
  const size = numberField(raw, "size");
  const mtimeMs = numberField(raw, "mtimeMs");
  const inode = numberField(raw, "inode");
  const device = numberField(raw, "device");
  if (path === undefined || size === undefined || mtimeMs === undefined || inode === undefined) {
    return undefined;
  }
  return { path, size, mtimeMs, inode, device: device ?? 0 };
}

function oneOf<T extends string>(raw: string | undefined, allowed: readonly T[]): T | undefined {
  return allowed.find((value) => value === raw);
}

function questionsOf(raw: JsonRecord): CheckRecord["questions"] {
  const questions: { id: QuestionId; verdict: Verdict }[] = [];
  for (const entry of arrayField(raw, "questions").filter(isJsonRecord)) {
    const id = oneOf(stringField(entry, "id"), ALL_QUESTION_IDS);
    const verdict = oneOf(stringField(entry, "verdict"), VERDICTS);
    if (id !== undefined && verdict !== undefined) {
      questions.push({ id, verdict });
    }
  }
  return questions;
}

/** A record line read back, or undefined when it is not a whole record. */
function readRecordLine(raw: JsonRecord): CheckRecord | undefined {
  const agent = recordField(raw, "agent");
  const build = recordField(raw, "build");
  const harness = stringField(raw, "harness");
  const name = stringField(agent, "name");
  const version = stringField(build, "version");
  const checkedAt = stringField(raw, "checkedAt");
  const trigger = oneOf(stringField(raw, "trigger"), TRIGGERS);
  const outcome = oneOf(stringField(raw, "outcome"), OUTCOMES);
  if (
    harness === undefined ||
    name === undefined ||
    version === undefined ||
    checkedAt === undefined ||
    trigger === undefined ||
    outcome === undefined
  ) {
    return undefined;
  }
  const agentMark: AgentMark = {
    name,
    version: stringField(agent, "version"),
    file: fileOf(recordField(agent, "file")),
  };
  const buildMark: BuildMark = {
    version,
    commit: stringField(build, "commit"),
    file: fileOf(recordField(build, "file")),
  };
  const reason = stringField(raw, "reason");
  return {
    harness,
    agent: agentMark,
    build: buildMark,
    checkedAt,
    trigger,
    outcome,
    reason,
    questions: questionsOf(raw),
    only: onlyOf(raw),
    conversation: conversationOf(recordField(raw, "conversation")),
  };
}

/** Whether the record is of a run of every question: only such a run is a check of the build. */
function isFullCheck(record: CheckRecord): boolean {
  return record.only === undefined;
}

function isSameFile(one: FileMark | undefined, other: FileMark | undefined): boolean {
  if (one === undefined || other === undefined) {
    return one === other;
  }
  return (
    one.size === other.size &&
    one.mtimeMs === other.mtimeMs &&
    one.inode === other.inode &&
    one.device === other.device
  );
}

/** Whether two marks name one build: the same version and commit, and the same file, or both run from source. */
function isSameBuild(one: BuildMark, other: BuildMark): boolean {
  return one.version === other.version && one.commit === other.commit && isSameFile(one.file, other.file);
}

export {
  fileJson as fileMarkJson,
  fileOf as fileMarkOf,
  isFullCheck,
  isSameBuild,
  isSameFile,
  readRecordLine,
  recordLineOf,
};
