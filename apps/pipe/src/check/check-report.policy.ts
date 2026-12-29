import { shortCommit } from "@seatd/protocol/build-identity";
import type { JsonRecord, JsonValue } from "../acp/acp-json.types.ts";
import { ALL_QUESTION_IDS } from "./check-questions.policy.ts";
import type { CheckRecord } from "./check-record.types.ts";
import type { Measure, QuestionResult } from "./check-result.types.ts";

/*
 * The check's report: one line for the run, one line per question (passed or failed, each measured time against its
 * bound, and for a failed measure what the message was waiting behind), and a closing line; or the same as one JSON
 * line. It says what was measured and nothing it did not see: a run asked for some questions by name says which, and
 * that the others were not asked, so it is not read as the build's check.
 */

const MS_PER_SECOND = 1000;
const MOST_SAID = 3;
const VERDICT_WORDS = {
  passed: "PASS",
  failed: "FAIL",
  unanswered: "UNANSWERED",
  notApplicable: "NOT APPLICABLE",
} as const;

/** What the report says of the run beyond its questions. */
interface ReportFacts {
  readonly record: CheckRecord;
  readonly conversation: string | undefined;
  readonly questions: readonly QuestionResult[];
  /** Processes the check started that were still running after it ended them. */
  readonly left: readonly { readonly pid: number; readonly args: string }[];
  readonly recordFile: string | undefined;
  readonly kept: string | undefined;
  /** A stop signal ended the run before it finished. */
  readonly isInterrupted: boolean;
}

function secondsOf(ms: number): string {
  return `${(ms / MS_PER_SECOND).toFixed(1)} s`;
}

function measureText(measure: Measure): string {
  let bound = "information, not judged";
  if (!measure.isInformation) {
    bound = "judged by order";
  }
  if (measure.boundMs !== undefined) {
    bound = `bound ${secondsOf(measure.boundMs)}`;
  }
  if (measure.ms === undefined && measure.isEndSeen) {
    // One judged by a count or an order, not a time: what was seen is its note.
    return `${measure.name}: ${measure.note ?? "seen"}`;
  }
  if (measure.ms === undefined) {
    return `${measure.name}: not measured, ${measure.note ?? "no reason recorded"}`;
  }
  let said = `${measure.name} ${secondsOf(measure.ms)} (${bound})`;
  if (!measure.isEndSeen) {
    said = `${measure.name}: not seen in ${secondsOf(measure.ms)} (${bound})`;
  }
  if (measure.waitingBehind.length > 0) {
    said += `, waiting behind ${measure.waitingBehind.slice(0, MOST_SAID).join("; ")}`;
  }
  if (measure.note !== undefined) {
    said += `: ${measure.note}`;
  }
  return said;
}

function questionLine(question: QuestionResult): string {
  return `${VERDICT_WORDS[question.verdict]} ${question.id}: ${question.measures.map(measureText).join(" | ")}`;
}

function headLine(facts: ReportFacts): string {
  const { agent, build } = facts.record;
  let commit = "no commit";
  if (build.commit !== undefined) {
    commit = shortCommit(build.commit);
  }
  let built = `seatd-pipe ${build.version} (${commit})`;
  if (build.file === undefined) {
    built = `seatd-pipe ${build.version} from source`;
  }
  const version = agent.version ?? "version not reported";
  let asked = "";
  if (facts.record.only !== undefined) {
    asked = `, asked only ${facts.record.only.join(", ")}`;
  }
  return `check ${facts.record.harness}: ${agent.name} ${version} on ${built}, ${facts.record.trigger}, ${facts.record.checkedAt}${asked}`;
}

/** What a run asked for some questions by name leaves unsaid of the build. */
function partialClause({ only }: CheckRecord): string {
  if (only === undefined) {
    return "";
  }
  const others = ALL_QUESTION_IDS.filter((id) => !only.includes(id));
  return `; partial run: ${others.length} other questions were not asked (${others.join(", ")}), so this is not the build's check and \`--status\` does not count it`;
}

/** What became of the conversation the run created in the agent's own history. */
function conversationClause(record: CheckRecord): string {
  const { conversation } = record;
  if (conversation === undefined) {
    return "";
  }
  const { name } = record.agent;
  if (conversation.id === undefined) {
    return `; a ${name} conversation it may have opened is not known by id and may still be in ${name}'s history: ${conversation.reason ?? "no reason recorded"}`;
  }
  if (conversation.isRemoved) {
    return `; its ${name} conversation ${conversation.id} was deleted by ${name}'s own delete command`;
  }
  return `; its ${name} conversation ${conversation.id} is still in ${name}'s history: ${conversation.reason ?? "no reason recorded"}`;
}

/** How many of the questions that apply to the agent passed, and how many do not apply. */
function passedText(questions: readonly QuestionResult[]): string {
  const asked = questions.filter((question) => question.verdict !== "notApplicable");
  const passed = asked.filter((question) => question.verdict === "passed").length;
  let said = `${passed} of ${asked.length} passed`;
  if (asked.length < questions.length) {
    said += `, ${questions.length - asked.length} not applicable`;
  }
  return said;
}

function closingLine(facts: ReportFacts): string {
  let said = passedText(facts.questions);
  if (facts.record.outcome === "notRun") {
    said = `not run: ${facts.record.reason ?? "no reason recorded"}`;
  }
  if (facts.left.length > 0) {
    said += `; still running after the check ended them: ${facts.left.map((entry) => entry.pid).join(", ")}`;
  }
  said += partialClause(facts.record);
  said += conversationClause(facts.record);
  if (facts.recordFile !== undefined) {
    said += `; recorded in ${facts.recordFile}`;
  }
  if (facts.kept !== undefined) {
    said += `; run kept in ${facts.kept}`;
  }
  return said;
}

function reportLines(facts: ReportFacts): readonly string[] {
  return [headLine(facts), ...facts.questions.map(questionLine), closingLine(facts)];
}

function measureJson(measure: Measure): JsonRecord {
  return {
    name: measure.name,
    ms: measure.ms ?? null,
    isEndSeen: measure.isEndSeen,
    boundMs: measure.boundMs ?? null,
    isInformation: measure.isInformation,
    verdict: measure.verdict,
    note: measure.note ?? null,
    waitingBehind: [...measure.waitingBehind],
  };
}

function questionJson(question: QuestionResult): JsonRecord {
  return {
    id: question.id,
    asks: question.asks,
    verdict: question.verdict,
    measures: question.measures.map(measureJson),
  };
}

/** A kept run answered again: one line per question and a closing line, or the same as one JSON line. */
function answeredAgainLines(input: {
  readonly folder: string;
  readonly questions: readonly QuestionResult[];
  readonly isJson: boolean;
}): readonly string[] {
  if (input.isJson) {
    return [JSON.stringify({ answeredAgain: input.folder, questions: input.questions.map(questionJson) })];
  }
  return [
    ...input.questions.map(questionLine),
    `${passedText(input.questions)}; answered again from ${input.folder} with the check data in force now`,
  ];
}

/** The questions a partial run was asked for, or null for a run of every question. */
function onlyJson(record: CheckRecord): JsonValue {
  if (record.only === undefined) {
    return null;
  }
  return [...record.only];
}

function reportJson(facts: ReportFacts): string {
  const { record } = facts;
  const report: JsonRecord = {
    harness: record.harness,
    agent: { name: record.agent.name, version: record.agent.version ?? null },
    build: {
      version: record.build.version,
      commit: record.build.commit ?? null,
      isSource: record.build.file === undefined,
    },
    checkedAt: record.checkedAt,
    trigger: record.trigger,
    outcome: record.outcome,
    reason: record.reason ?? null,
    only: onlyJson(record),
    conversation: facts.conversation ?? null,
    conversationRemoved: record.conversation?.isRemoved ?? null,
    questions: facts.questions.map(questionJson),
    left: facts.left.map((entry) => entry.pid),
    recordFile: facts.recordFile ?? null,
    kept: facts.kept ?? null,
  };
  return JSON.stringify(report);
}

export type { ReportFacts };
export { answeredAgainLines, reportJson, reportLines };
